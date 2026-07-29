# Power of Two Choices Lab

An interactive PureScript experiment showing how incomplete or delayed load
telemetry can turn a smart load balancer into a positive feedback loop.

**Live model:** four policies receive the same deterministic request stream:

1. random backend;
2. round robin;
3. power of two choices using the live queue;
4. power of two choices using a delayed, incomplete queue snapshot.

The last policy is the trap. Backends without measurements appear to have a
queue of zero, so the balancer repeatedly prefers them—even when they are the
slowest and most overloaded machines in the pool.

> The demo does not fake its headline numbers in the browser. The discrete-event
> model lives in [`src/Model.purs`](src/Model.purs), is compiled by PureScript,
> and the API returns a SHA-256 proof over the source and generated module.

## Run it

Requires Node.js 22.5 or newer. The repository pins a Node 24 binary for local
scripts, so installation also works from an older system Node.

```bash
npm ci
npm test
npm start
```

Open <http://localhost:8080>.

Or use Docker:

```bash
docker compose up --build
```

## Reproduce the experiment

Print the complete comparison:

```bash
npm run simulate
```

Change the observation window or coverage:

```bash
npm run simulate -- \
  --observationIntervalTicks=20 \
  --telemetryCoveragePercent=60
```

Export all three signal types in OTLP/JSON envelopes:

```bash
npm run telemetry -- --format=otlp > signals.json
```

The HTTP API exposes the same data:

```bash
curl 'http://localhost:8080/api/simulate?telemetryCoveragePercent=75'
curl 'http://localhost:8080/api/telemetry?format=otlp'
```

## What the model does

Each tick has two phases:

1. every backend drains up to its service capacity;
2. the balancer assigns the tick's new requests, one at a time.

The final backends have lower service capacity. A fresh two-choice policy
compares their actual queues and naturally routes around them. The blindspot
policy only refreshes its measured subset every *N* ticks; an unmeasured
backend's load is represented as zero. All four policies use the same seeded
pseudo-random sequence, so changes are deterministic and reviewable.

Projected request wait is:

```text
1 + queue_depth_at_assignment / backend_service_capacity
```

The model reports p50 and p99 projected wait, final and peak queues, assignment
skew, queue visibility, and per-backend results. This is an educational
discrete-event model, not a production capacity planner.

## Why “two choices” is interesting

The power-of-two-choices result says that choosing the less-loaded of two
randomly sampled destinations dramatically improves balance versus one random
choice. Michael Mitzenmacher's thesis is the canonical treatment of the
phenomenon ([UC Berkeley technical report](https://www2.eecs.berkeley.edu/Pubs/TechRpts/1996/7979.html)).

This is not just theoretical machinery. Envoy's least-request policy defaults
to a `choice_count` of two and selects the candidate with fewer active requests
([Envoy least-request policy reference](https://www.envoyproxy.io/docs/envoy/latest/api-v3/extensions/load_balancing_policies/least_request/v3/least_request.proto)).

But the comparison is only as sound as its inputs. If “active requests” or queue
depth is missing for a subset of backends, missing-as-zero is not neutral. It
systematically advertises the least observable backend as the best target.

## The telemetry contract

Every run can emit metrics, a structured finding log, and comparison spans:

| Signal | Name | Useful dimensions |
| --- | --- | --- |
| metric | `lab.backend.queue.depth` | `backend.id`, `backend.class`, `telemetry.measured`, `balancer.strategy` |
| metric | `lab.backend.assignments` | `backend.id`, `balancer.strategy` |
| metric | `lab.load_balancer.queue.depth` | `balancer.strategy` |
| metric | `lab.load_balancer.queue.observed` | `balancer.strategy` |
| metric | `lab.load_balancer.wait.p99` | `balancer.strategy` |
| metric | `lab.telemetry.queue.visibility` | `balancer.strategy` |
| log | finding | `lab.hidden_requests`, `lab.queue_multiplier` |
| span | `load-balancer.run` | policy outcome attributes |

Three high-value investigations in telemetry.sh:

- compare `queue.depth` with `queue.observed` by policy;
- group backend queue and assignments by `telemetry.measured`;
- find backends whose assignment rate rises while completion capacity is flat.

Aggregate pool utilization can look healthy throughout the incident. The
backend dimension and the gap between actual and observed work are what reveal
the feedback loop.

## Repository map

```text
src/Model.purs       PureScript simulation and policy logic
src/server.mjs       HTTP/CLI adapter and OTLP/JSON projection
public/              Zero-dependency interactive UI
tests/               Determinism, model, and telemetry contract tests
.github/workflows/   Node, PureScript, tests, and container CI
```

## Configuration

| Input | Default | Meaning |
| --- | ---: | --- |
| `servers` | 16 | number of backends |
| `arrivalsPerTick` | 40 | offered load |
| `normalServicePerTick` | 3 | normal backend capacity |
| `slowServerCount` | 2 | low-capacity backends at the end of the pool |
| `slowServicePerTick` | 1 | slow backend capacity |
| `ticks` | 120 | experiment duration |
| `observationIntervalTicks` | 10 | queue snapshot refresh interval |
| `telemetryCoveragePercent` | 75 | share of backends represented in the snapshot |
| `seed` | 4242 | deterministic pseudo-random seed |

## License

MIT
