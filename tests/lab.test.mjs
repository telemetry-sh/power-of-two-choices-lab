import assert from "node:assert/strict";
import { test } from "node:test";

import {
  asOtlpJson,
  defaults,
  normalizeScenario,
  runSimulation,
  telemetryFrom,
} from "../src/server.mjs";

test("scenario normalization clamps coupled fields", () => {
  const scenario = normalizeScenario({
    servers: 4,
    slowServerCount: 99,
    normalServicePerTick: 2,
    slowServicePerTick: 10,
    telemetryCoveragePercent: 0,
  });
  assert.equal(scenario.servers, 4);
  assert.equal(scenario.slowServerCount, 3);
  assert.equal(scenario.slowServicePerTick, 2);
  assert.equal(scenario.telemetryCoveragePercent, 5);
});

test("PureScript simulation is deterministic apart from its timestamp", async () => {
  const left = await runSimulation(defaults);
  const right = await runSimulation(defaults);
  assert.deepEqual(left.strategies, right.strategies);
  assert.equal(left.runtime.model_sha256, right.runtime.model_sha256);
  assert.match(left.runtime.compiler, /^purs 0\.15\./);
});

test("fresh two-choice routing avoids the incomplete-telemetry trap", async () => {
  const simulation = await runSimulation(defaults);
  const fresh = simulation.strategies.find(({ id }) => id === "two_choice_fresh");
  const blind = simulation.strategies.find(({ id }) => id === "two_choice_blindspot");

  assert.ok(blind.actual_queue > fresh.actual_queue);
  assert.ok(blind.p99_projected_wait_ticks > fresh.p99_projected_wait_ticks);
  assert.ok(blind.hidden_queue > 0);
  assert.ok(blind.queue_visibility_percent < 100);
  assert.ok(blind.observed_queue < blind.actual_queue);
});

test("telemetry contains backend dimensions and valid OTLP signal envelopes", async () => {
  const simulation = await runSimulation(defaults);
  const telemetry = telemetryFrom(simulation);
  const otlp = asOtlpJson(telemetry, 1_700_000_000_000);

  assert.equal(telemetry.resource["telemetry.sdk.language"], "purescript");
  assert.ok(
    telemetry.metrics.some(
      ({ name, attributes }) =>
        name === "lab.backend.queue.depth" &&
        attributes["backend.class"] === "slow" &&
        attributes["telemetry.measured"] === false,
    ),
  );
  assert.equal(otlp.resourceMetrics.length, 1);
  assert.equal(otlp.resourceLogs.length, 1);
  assert.equal(otlp.resourceSpans.length, 1);
});
