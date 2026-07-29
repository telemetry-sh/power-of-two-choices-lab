import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const publicRoot = join(root, "public");

export const strategies = [
  {
    id: "random_one",
    label: "Random one",
    modelStrategy: 0,
    color: "#99a3ad",
    description: "One random backend. No load signal, no feedback loop.",
  },
  {
    id: "round_robin",
    label: "Round robin",
    modelStrategy: 1,
    color: "#7fb7ff",
    description: "Even assignments, regardless of heterogeneous service capacity.",
  },
  {
    id: "two_choice_fresh",
    label: "Two choices · fresh",
    modelStrategy: 2,
    color: "#4de3ad",
    description: "Samples two backends and uses the lower live queue.",
  },
  {
    id: "two_choice_blindspot",
    label: "Two choices · blindspot",
    modelStrategy: 3,
    color: "#ff6b6b",
    description: "Samples two backends using delayed, incomplete queue telemetry.",
  },
];

export const defaults = Object.freeze({
  servers: 16,
  arrivalsPerTick: 40,
  normalServicePerTick: 3,
  slowServerCount: 2,
  slowServicePerTick: 1,
  ticks: 120,
  observationIntervalTicks: 10,
  telemetryCoveragePercent: 75,
  seed: 4242,
});

const bounds = {
  servers: [2, 64],
  arrivalsPerTick: [1, 1000],
  normalServicePerTick: [1, 50],
  slowServerCount: [1, 63],
  slowServicePerTick: [1, 50],
  ticks: [20, 1000],
  observationIntervalTicks: [1, 100],
  telemetryCoveragePercent: [5, 100],
  seed: [1, 65535],
};

const asInt = (value, fallback, [min, max]) => {
  const parsed = Number.parseInt(value, 10);
  return Math.min(max, Math.max(min, Number.isFinite(parsed) ? parsed : fallback));
};

export function normalizeScenario(input = {}) {
  const scenario = Object.fromEntries(
    Object.entries(defaults).map(([key, fallback]) => [
      key,
      asInt(input[key], fallback, bounds[key]),
    ]),
  );
  scenario.slowServerCount = Math.min(scenario.servers - 1, scenario.slowServerCount);
  scenario.slowServicePerTick = Math.min(
    scenario.normalServicePerTick,
    scenario.slowServicePerTick,
  );
  return scenario;
}

let modelPromise;
async function loadModel() {
  modelPromise ??= import(join(root, "output/Model/index.js"));
  return modelPromise;
}

const snake = (value) => value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

function snakeKeys(record) {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => {
      if (key === "timeline") {
        return [
          key,
          value.map((point) =>
            Object.fromEntries(Object.entries(point).map(([k, v]) => [snake(k), v])),
          ),
        ];
      }
      return [snake(key), value];
    }),
  );
}

async function runtimeProof() {
  const [source, compiled, packageJson] = await Promise.all([
    readFile(join(root, "src", "Model.purs")),
    readFile(join(root, "output", "Model", "index.js")),
    readFile(join(root, "package.json"), "utf8"),
  ]);
  const version = JSON.parse(packageJson).devDependencies.purescript;
  return {
    language: "PureScript",
    compiler: `purs ${version}`,
    source: "src/Model.purs",
    compiled_module: "output/Model/index.js",
    model_sha256: createHash("sha256").update(source).update(compiled).digest("hex"),
  };
}

export async function runSimulation(input = {}) {
  const scenario = normalizeScenario(input);
  const model = await loadModel();
  const results = strategies.map((strategy) => ({
    ...strategy,
    ...snakeKeys(
      model.simulate({
        ...scenario,
        strategy: strategy.modelStrategy,
      }),
    ),
  }));
  const fresh = results.find(({ id }) => id === "two_choice_fresh");
  const blind = results.find(({ id }) => id === "two_choice_blindspot");
  const queueMultiplier =
    fresh.actual_queue === 0
      ? blind.actual_queue
      : Number((blind.actual_queue / fresh.actual_queue).toFixed(1));
  const p99Multiplier =
    fresh.p99_projected_wait_ticks === 0
      ? blind.p99_projected_wait_ticks
      : Number(
          (
            blind.p99_projected_wait_ticks / fresh.p99_projected_wait_ticks
          ).toFixed(1),
        );
  return {
    lab: "power-of-two-choices",
    generated_at: new Date().toISOString(),
    scenario,
    runtime: await runtimeProof(),
    finding: {
      headline:
        "Two choices only works when the choices can see comparable load.",
      queue_multiplier: queueMultiplier,
      p99_wait_multiplier: p99Multiplier,
      hidden_requests: blind.hidden_queue,
      summary: `The telemetry-blind picker ends with ${blind.actual_queue} queued requests (${queueMultiplier}× fresh) while reporting ${blind.observed_queue}.`,
    },
    strategies: results,
  };
}

function metric(name, description, unit, value, attributes) {
  return { name, description, unit, value, attributes };
}

export function telemetryFrom(simulation) {
  const metrics = simulation.strategies.flatMap((result) => {
    const attributes = {
      "lab.name": simulation.lab,
      "balancer.strategy": result.id,
    };
    return [
      metric(
        "lab.load_balancer.queue.depth",
        "Actual requests waiting across all backends",
        "{request}",
        result.actual_queue,
        attributes,
      ),
      metric(
        "lab.load_balancer.queue.observed",
        "Queue depth visible to the load balancer",
        "{request}",
        result.observed_queue,
        attributes,
      ),
      metric(
        "lab.load_balancer.wait.p99",
        "Projected p99 request wait",
        "{tick}",
        result.p99_projected_wait_ticks,
        attributes,
      ),
      metric(
        "lab.load_balancer.backend.max_share",
        "Largest share of assignments received by one backend",
        "%",
        result.max_backend_share_percent,
        attributes,
      ),
      metric(
        "lab.telemetry.queue.visibility",
        "Share of actual queued work represented in telemetry",
        "%",
        result.queue_visibility_percent,
        attributes,
      ),
    ];
  });

  const backendMetrics = simulation.strategies.flatMap((result) =>
    result.final_queues.flatMap((queue, index) => {
      const attributes = {
        "lab.name": simulation.lab,
        "balancer.strategy": result.id,
        "backend.id": `backend-${String(index + 1).padStart(2, "0")}`,
        "backend.class":
          index >= simulation.scenario.servers - simulation.scenario.slowServerCount
            ? "slow"
            : "normal",
        "telemetry.measured":
          result.id !== "two_choice_blindspot" || index < result.measured_servers,
      };
      return [
        metric(
          "lab.backend.queue.depth",
          "Actual queue depth for one backend",
          "{request}",
          queue,
          attributes,
        ),
        metric(
          "lab.backend.assignments",
          "Requests assigned to one backend",
          "{request}",
          result.assignments[index],
          attributes,
        ),
      ];
    }),
  );

  return {
    resource: {
      "service.name": "power-of-two-choices-lab",
      "service.version": "1.0.0",
      "telemetry.sdk.language": "purescript",
      "lab.model.sha256": simulation.runtime.model_sha256,
    },
    metrics: [...metrics, ...backendMetrics],
    logs: [
      {
        timestamp: simulation.generated_at,
        severity: "WARN",
        body: simulation.finding.summary,
        attributes: {
          "lab.name": simulation.lab,
          "lab.hidden_requests": simulation.finding.hidden_requests,
          "lab.queue_multiplier": simulation.finding.queue_multiplier,
        },
      },
    ],
    traces: simulation.strategies.map((result, index) => ({
      trace_id: createHash("sha256")
        .update(`${simulation.runtime.model_sha256}:${result.id}`)
        .digest("hex")
        .slice(0, 32),
      span_id: String(index + 1).padStart(16, "0"),
      name: "load-balancer.run",
      duration_ticks: simulation.scenario.ticks,
      attributes: {
        "balancer.strategy": result.id,
        "queue.actual": result.actual_queue,
        "queue.observed": result.observed_queue,
        "wait.p99_ticks": result.p99_projected_wait_ticks,
      },
    })),
  };
}

function otlpAttributes(attributes) {
  return Object.entries(attributes).map(([key, value]) => ({
    key,
    value:
      typeof value === "boolean"
        ? { boolValue: value }
        : typeof value === "number"
          ? { intValue: String(value) }
          : { stringValue: String(value) },
  }));
}

export function asOtlpJson(telemetry, timestamp = Date.now()) {
  const timeUnixNano = `${BigInt(timestamp) * 1_000_000n}`;
  const resource = { attributes: otlpAttributes(telemetry.resource) };
  return {
    resourceMetrics: [
      {
        resource,
        scopeMetrics: [
          {
            scope: { name: "power-of-two-choices-lab" },
            metrics: telemetry.metrics.map((item) => ({
              name: item.name,
              description: item.description,
              unit: item.unit,
              gauge: {
                dataPoints: [
                  {
                    timeUnixNano,
                    asInt: String(item.value),
                    attributes: otlpAttributes(item.attributes),
                  },
                ],
              },
            })),
          },
        ],
      },
    ],
    resourceLogs: [
      {
        resource,
        scopeLogs: [
          {
            scope: { name: "power-of-two-choices-lab" },
            logRecords: telemetry.logs.map((item) => ({
              timeUnixNano,
              severityText: item.severity,
              body: { stringValue: item.body },
              attributes: otlpAttributes(item.attributes),
            })),
          },
        ],
      },
    ],
    resourceSpans: [
      {
        resource,
        scopeSpans: [
          {
            scope: { name: "power-of-two-choices-lab" },
            spans: telemetry.traces.map((item) => ({
              traceId: item.trace_id,
              spanId: item.span_id,
              name: item.name,
              startTimeUnixNano: timeUnixNano,
              endTimeUnixNano: `${
                BigInt(timestamp + item.duration_ticks) * 1_000_000n
              }`,
              attributes: otlpAttributes(item.attributes),
            })),
          },
        ],
      },
    ],
  };
}

function json(response, status, body) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
  });
  response.end(`${JSON.stringify(body, null, 2)}\n`);
}

const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

async function serveStatic(pathname, response) {
  const requested = pathname === "/" ? "index.html" : pathname.slice(1);
  const safe = normalize(requested).replace(/^(\.\.[/\\])+/, "");
  const path = join(publicRoot, safe);
  if (!path.startsWith(publicRoot)) {
    json(response, 403, { error: "forbidden" });
    return;
  }
  try {
    const details = await stat(path);
    if (!details.isFile()) throw new Error("not a file");
    const body = await readFile(path);
    response.writeHead(200, {
      "content-type": contentTypes[extname(path)] ?? "application/octet-stream",
      "cache-control": "public, max-age=60",
    });
    response.end(body);
  } catch {
    json(response, 404, { error: "not found" });
  }
}

export function createLabServer() {
  return createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method !== "GET") {
      json(response, 405, { error: "method not allowed" });
      return;
    }
    try {
      if (url.pathname === "/healthz") {
        json(response, 200, { status: "ok", model: "PureScript" });
        return;
      }
      if (url.pathname === "/api/simulate") {
        json(response, 200, await runSimulation(Object.fromEntries(url.searchParams)));
        return;
      }
      if (url.pathname === "/api/telemetry") {
        const simulation = await runSimulation(Object.fromEntries(url.searchParams));
        const telemetry = telemetryFrom(simulation);
        json(
          response,
          200,
          url.searchParams.get("format") === "otlp"
            ? asOtlpJson(telemetry)
            : telemetry,
        );
        return;
      }
      await serveStatic(url.pathname, response);
    } catch (error) {
      json(response, 500, { error: error.message });
    }
  });
}

async function main() {
  const [command = "serve", ...args] = process.argv.slice(2);
  const input = Object.fromEntries(
    args
      .filter((argument) => argument.startsWith("--") && argument.includes("="))
      .map((argument) => argument.slice(2).split(/=(.*)/s).slice(0, 2)),
  );
  if (command === "simulate") {
    process.stdout.write(`${JSON.stringify(await runSimulation(input), null, 2)}\n`);
    return;
  }
  if (command === "telemetry") {
    const telemetry = telemetryFrom(await runSimulation(input));
    process.stdout.write(
      `${JSON.stringify(input.format === "otlp" ? asOtlpJson(telemetry) : telemetry, null, 2)}\n`,
    );
    return;
  }
  if (command !== "serve") {
    throw new Error(`unknown command: ${command}`);
  }
  const port = asInt(process.env.PORT, 8080, [1, 65535]);
  createLabServer().listen(port, "0.0.0.0", () => {
    process.stdout.write(
      `power-of-two-choices-lab listening on http://localhost:${port}\n`,
    );
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.stack ?? error.message}\n`);
    process.exitCode = 1;
  });
}
