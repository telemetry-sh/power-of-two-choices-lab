const form = document.querySelector("#controls");
const grid = document.querySelector("#strategy-grid");
const finding = document.querySelector("#finding");
const queueChart = document.querySelector("#queue-chart");
const backendBars = document.querySelector("#backend-bars");
const payloadPreview = document.querySelector("#payload-preview");
const copyPayload = document.querySelector("#copy-payload");
const copyCommand = document.querySelector("#copy-command");

let lastPayload = "";
let timer;

function parameters() {
  return new URLSearchParams(new FormData(form));
}

function updateOutputs() {
  for (const input of form.elements) {
    if (!(input instanceof HTMLInputElement)) continue;
    const output = form.querySelector(`output[for="${input.id}"]`);
    if (!output) continue;
    const suffix =
      input.id === "telemetryCoveragePercent"
        ? "%"
        : input.id === "observationIntervalTicks"
          ? " ticks"
          : "";
    output.value = `${input.value}${suffix}`;
  }
}

const format = (value) => new Intl.NumberFormat("en-US").format(value);

function strategyCard(strategy, bestP99) {
  const ratio =
    bestP99 === 0
      ? "—"
      : `${(strategy.p99_projected_wait_ticks / bestP99).toFixed(1)}×`;
  return `
    <article class="strategy-card" style="--strategy-color:${strategy.color}">
      <header>
        <span>${strategy.id.replaceAll("_", " ")}</span>
        <h3>${strategy.label}</h3>
        <p>${strategy.description}</p>
      </header>
      <div class="big-stat">
        <strong>${format(strategy.actual_queue)}</strong>
        <span>requests still queued</span>
      </div>
      <div class="mini-stats">
        <div class="mini-stat">
          <strong>${format(strategy.p99_projected_wait_ticks)}t</strong>
          <span>projected p99</span>
        </div>
        <div class="mini-stat">
          <strong>${ratio}</strong>
          <span>vs best p99</span>
        </div>
        <div class="mini-stat">
          <strong>${strategy.max_backend_share_percent}%</strong>
          <span>max backend share</span>
        </div>
        <div class="mini-stat">
          <strong>${strategy.queue_visibility_percent}%</strong>
          <span>queue visible</span>
        </div>
      </div>
    </article>`;
}

function path(points, field, maxValue) {
  if (!points.length) return "";
  return points
    .map((point, index) => {
      const x = (index / Math.max(1, points.length - 1)) * 1000;
      const y = 300 - (point[field] / Math.max(1, maxValue)) * 270;
      return `${index === 0 ? "M" : "L"}${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");
}

function renderChart(strategy) {
  const points = strategy.timeline;
  const maxValue = Math.max(
    1,
    ...points.flatMap((point) => [point.actual_queue, point.observed_queue]),
  );
  const actualPath = path(points, "actual_queue", maxValue);
  const observedPath = path(points, "observed_queue", maxValue);
  const areaPath = `${actualPath} L1000,300 L0,300 Z`;
  queueChart.innerHTML = `
    <line class="chart-grid" x1="0" y1="30" x2="1000" y2="30"></line>
    <line class="chart-grid" x1="0" y1="120" x2="1000" y2="120"></line>
    <line class="chart-grid" x1="0" y1="210" x2="1000" y2="210"></line>
    <line class="chart-grid" x1="0" y1="300" x2="1000" y2="300"></line>
    <path class="chart-area" d="${areaPath}"></path>
    <path class="chart-actual" d="${actualPath}"></path>
    <path class="chart-observed" d="${observedPath}"></path>
  `;
}

function renderBackends(strategy) {
  const maxQueue = Math.max(1, ...strategy.final_queues);
  backendBars.innerHTML = strategy.final_queues
    .map((queue, index) => {
      const unmeasured = index >= strategy.measured_servers;
      return `<div
        class="backend-bar${unmeasured ? " unmeasured" : ""}"
        data-label="${index + 1}"
        title="backend ${index + 1}: ${queue} queued${unmeasured ? ", not measured" : ""}"
        style="height:${Math.max(2, (queue / maxQueue) * 100)}%"
      ></div>`;
    })
    .join("");
}

async function run() {
  updateOutputs();
  finding.classList.add("loading");
  try {
    const query = parameters();
    const [simulationResponse, telemetryResponse] = await Promise.all([
      fetch(`/api/simulate?${query}`),
      fetch(`/api/telemetry?format=otlp&${query}`),
    ]);
    if (!simulationResponse.ok || !telemetryResponse.ok) {
      throw new Error("the model API returned an error");
    }
    const [simulation, telemetry] = await Promise.all([
      simulationResponse.json(),
      telemetryResponse.json(),
    ]);
    const bestP99 = Math.min(
      ...simulation.strategies.map((strategy) => strategy.p99_projected_wait_ticks),
    );
    grid.innerHTML = simulation.strategies
      .map((strategy) => strategyCard(strategy, bestP99))
      .join("");

    finding.innerHTML = `
      <span class="pulse"></span>
      <div>
        <small>finding · ${simulation.runtime.compiler} · ${simulation.runtime.model_sha256.slice(0, 10)}</small>
        <strong>
          Blind telemetry leaves ${format(simulation.finding.hidden_requests)} requests hidden
          and drives ${simulation.finding.p99_wait_multiplier}× the fresh-policy p99 wait.
        </strong>
      </div>`;

    const blind = simulation.strategies.find(
      ({ id }) => id === "two_choice_blindspot",
    );
    renderChart(blind);
    renderBackends(blind);

    const preview = {
      resourceMetrics: telemetry.resourceMetrics.map((item) => ({
        resource: item.resource,
        metrics: item.scopeMetrics[0].metrics
          .filter((metric) =>
            [
              "lab.load_balancer.queue.depth",
              "lab.telemetry.queue.visibility",
              "lab.backend.queue.depth",
            ].includes(metric.name),
          )
          .slice(0, 5),
      })),
      resourceLogs: telemetry.resourceLogs,
      resourceSpans: telemetry.resourceSpans,
    };
    lastPayload = JSON.stringify(preview, null, 2);
    payloadPreview.textContent = lastPayload;
  } catch (error) {
    finding.innerHTML = `<div><small>model error</small><strong>${error.message}</strong></div>`;
    payloadPreview.textContent = JSON.stringify({ error: error.message }, null, 2);
  } finally {
    finding.classList.remove("loading");
  }
}

form.addEventListener("input", () => {
  updateOutputs();
  clearTimeout(timer);
  timer = setTimeout(run, 140);
});

copyPayload.addEventListener("click", async () => {
  await navigator.clipboard.writeText(lastPayload);
  copyPayload.textContent = "copied";
  setTimeout(() => {
    copyPayload.textContent = "copy payload";
  }, 1200);
});

copyCommand.addEventListener("click", async () => {
  await navigator.clipboard.writeText(
    `curl '${location.origin}/api/telemetry?format=otlp'`,
  );
  copyCommand.textContent = "copied";
  setTimeout(() => {
    copyCommand.textContent = "copy curl command";
  }, 1200);
});

run();
