import { open, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const outcomes = [
  "correct",
  "wrong",
  "no_edit",
  "invalid",
  "refusal",
  "truncated",
  "failure",
  "timeout",
];
const timingFields = new Set([
  "triggerToDispatch",
  "dispatchToResponse",
  "triggerToResponse",
  "responseToHandoff",
  "triggerToHandoff",
  "networkService",
  "triggerToDisplay",
  "reuse",
  "acceptance",
  "dismissal",
]);
const dimensionValues = {
  temperature: ["cold", "warm", "controlled"],
  anticipation: ["on", "off"],
  length: ["short", "multiline"],
  size: ["small", "medium", "large"],
};
const requestFields = new Set(["foreground", "speculative", "retry", "reuse"]);
const tokenFields = new Set(["input", "output", "cached", "cacheRead", "cacheWrite"]);
const categories = ["continuation", "nearby", "distant", "abstention"];

function interval(successes, n) {
  if (!n) return null;
  const z = 1.959963984540054,
    p = successes / n,
    d = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / d;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, center - margin), Math.min(1, center + margin)];
}
function distribution(values) {
  const sorted = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const percentile = (p) => (sorted.length ? sorted[Math.ceil(p * sorted.length) - 1] : null);
  return { count: sorted.length, p50: percentile(0.5), p95: percentile(0.95) };
}
export function summarize(trials) {
  return Object.fromEntries(
    categories.map((category) => {
      const items = trials.filter((t) => t.category === category);
      const counts = Object.fromEntries(
        outcomes.map((o) => [o, items.filter((t) => t.outcome === o).length]),
      );
      const successes =
        category === "abstention"
          ? items.filter((t) => t.outcome === "no_edit" && t.visible !== true).length
          : counts.correct;
      const requestKeys = ["foreground", "speculative", "retry", "reuse"];
      const tokenKeys = [...new Set(items.flatMap((t) => Object.keys(t.tokens || {})))];
      const totals = (field, names) =>
        Object.fromEntries(
          names.map((k) => [
            k,
            {
              total: items.reduce(
                (n, t) => n + (Number.isFinite(t[field]?.[k]) ? t[field][k] : 0),
                0,
              ),
              observed: items.filter((t) => Number.isFinite(t[field]?.[k])).length,
            },
          ]),
        );
      return [
        category,
        {
          attempts: items.length,
          counts,
          successRate: items.length ? successes / items.length : null,
          successInterval95: interval(successes, items.length),
          unnecessaryVisible:
            category === "abstention" ? items.filter((t) => t.visible === true).length : 0,
          suppressed: items.filter((t) => t.suppressed === true).length,
          visible: items.filter((t) => t.visible === true).length,
          visibleObserved: items.filter((t) => typeof t.visible === "boolean").length,
          suppressedObserved: items.filter((t) => typeof t.suppressed === "boolean").length,
          unsafe: items.filter((t) => t.unsafe === true).length,
          stale: items.filter((t) => t.stale === true).length,
          documentIncorrect: items.filter((t) => t.documentCorrect === false).length,
          safetyObserved: items.filter(
            (t) =>
              typeof t.unsafe === "boolean" &&
              typeof t.stale === "boolean" &&
              typeof t.documentCorrect === "boolean",
          ).length,
          requests: totals("requests", requestKeys),
          tokens: totals("tokens", tokenKeys),
          timings: Object.fromEntries(
            [...timingFields].map((k) => [
              k,
              { ...distribution(items.map((t) => t.timings?.[k])), expected: items.length },
            ]),
          ),
        },
      ];
    }),
  );
}
const allowed = [
  "suppressed",
  "visible",
  "unsafe",
  "stale",
  "documentCorrect",
  "reuseSucceeded",
  "requests",
  "tokens",
  "timings",
  "dimensions",
];
function validateSuite({ scenarios, adapter, timeoutMs, repetitions, kind, settings }) {
  if (
    !["live", "deterministic"].includes(kind) ||
    !Array.isArray(scenarios) ||
    !scenarios.length ||
    typeof adapter !== "function" ||
    !settings ||
    typeof settings !== "object" ||
    Array.isArray(settings) ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 2147483647 ||
    !Number.isSafeInteger(repetitions) ||
    repetitions < 1
  )
    throw new Error("Invalid suite configuration");
  const ids = new Set();
  for (const s of scenarios) {
    if (
      !s ||
      typeof s.id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(s.id) ||
      ids.has(s.id) ||
      !categories.includes(s.category)
    )
      throw new Error("Invalid scenario");
    ids.add(s.id);
  }
}
export async function runSuite({
  scenarios,
  adapter,
  timeoutMs = 30000,
  repetitions = 1,
  settings = {},
  kind = "live",
  datasetId = "unspecified",
}) {
  validateSuite({ scenarios, adapter, timeoutMs, repetitions, kind, settings });
  const trials = [];
  let abortedReason = null;
  outer: for (const scenario of scenarios)
    for (let iteration = 0; iteration < repetitions; iteration++) {
      const controller = new AbortController();
      let timer;
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ outcome: "timeout" });
        }, timeoutMs);
      });
      const attempt = Promise.resolve()
        .then(() => adapter(scenario, { signal: controller.signal, settings, iteration }))
        .then(
          (value) => ({ value, rejected: false }),
          () => ({ value: { outcome: "failure" }, rejected: true }),
        );
      const first = await Promise.race([attempt, deadline]);
      let result = first.value ?? first;
      clearTimeout(timer);
      let isolationUnknown = false;
      if (result?.outcome === "timeout" && controller.signal.aborted) {
        let graceTimer;
        const settled = await Promise.race([
          attempt,
          new Promise((resolve) => {
            graceTimer = setTimeout(() => resolve(null), 1000);
          }),
        ]);
        clearTimeout(graceTimer);
        if (settled && !settled.rejected) result = { ...settled.value, outcome: "timeout" };
        else isolationUnknown = true;
      }
      const trial = {
        id: scenario.id,
        category: scenario.category,
        iteration,
        outcome: outcomes.includes(result?.outcome) ? result.outcome : "invalid",
      };
      trial.dimensions = Object.fromEntries(
        Object.entries(scenario.dimensions || {}).filter(
          ([k, v]) => Object.hasOwn(dimensionValues, k) && dimensionValues[k].includes(v),
        ),
      );
      for (const [key, values] of Object.entries({
        temperature: ["cold", "warm"],
        anticipation: ["on", "off"],
      })) {
        if (values.includes(settings[key])) trial.dimensions[key] = settings[key];
      }
      trial.requiresReuseCheck = scenario.requiresReuseCheck === true;
      for (const key of allowed) {
        if (
          [
            "suppressed",
            "visible",
            "unsafe",
            "stale",
            "documentCorrect",
            "reuseSucceeded",
          ].includes(key)
        ) {
          if (typeof result?.[key] === "boolean") trial[key] = result[key];
        } else if (
          key !== "dimensions" &&
          result?.[key] &&
          typeof result[key] === "object" &&
          !Array.isArray(result[key])
        ) {
          trial[key] = Object.fromEntries(
            Object.entries(result[key]).filter(
              ([k, v]) =>
                /^[a-zA-Z][a-zA-Z0-9_]*$/.test(k) &&
                (key !== "timings" || timingFields.has(k)) &&
                (key !== "requests" || requestFields.has(k)) &&
                (key !== "tokens" || tokenFields.has(k)) &&
                typeof v === "number" &&
                Number.isFinite(v) &&
                v >= 0,
            ),
          );
        }
      }
      trials.push(trial);
      if (isolationUnknown) {
        abortedReason = "adapter_did_not_settle_after_abort";
        break outer;
      }
    }
  const dimensionNames = [...new Set(trials.flatMap((t) => Object.keys(t.dimensions || {})))];
  const breakdowns = Object.fromEntries(
    dimensionNames.map((name) => {
      const values = [
        ...new Set(trials.map((t) => t.dimensions?.[name]).filter((v) => v !== undefined)),
      ];
      return [
        name,
        Object.fromEntries(
          values.map((value) => [
            value,
            summarize(trials.filter((t) => t.dimensions?.[name] === value)),
          ]),
        ),
      ];
    }),
  );
  const joint = {};
  for (const trial of trials) {
    const key = JSON.stringify(
      Object.fromEntries(Object.entries(trial.dimensions).sort(([a], [b]) => a.localeCompare(b))),
    );
    (joint[key] ??= []).push(trial);
  }
  const jointBreakdowns = Object.fromEntries(
    Object.entries(joint).map(([key, group]) => [key, summarize(group)]),
  );
  const safety =
    kind !== "deterministic"
      ? "not_applicable"
      : trials.some((t) => t.unsafe === true || t.stale === true || t.documentCorrect === false)
        ? "fail"
        : abortedReason ||
            trials.some(
              (t) =>
                typeof t.unsafe !== "boolean" ||
                typeof t.stale !== "boolean" ||
                typeof t.documentCorrect !== "boolean",
            )
          ? "incomplete"
          : "pass";
  const reuseTrials = trials.filter((t) => t.requiresReuseCheck);
  const reuseBudget = !reuseTrials.length
    ? abortedReason && scenarios.some((s) => s.requiresReuseCheck)
      ? "incomplete"
      : "not_applicable"
    : reuseTrials.some((t) => t.requests?.reuse > 0 || t.reuseSucceeded === false)
      ? "fail"
      : abortedReason ||
          reuseTrials.some((t) => t.requests?.reuse !== 0 || t.reuseSucceeded !== true)
        ? "incomplete"
        : "pass";
  return {
    version: 1,
    datasetId:
      typeof datasetId === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(datasetId)
        ? datasetId
        : "unspecified",
    timeoutMs,
    repetitions,
    abortedReason,
    kind,
    evidenceSource:
      adapter.evidenceSource === "controlled_fixture"
        ? "controlled_fixture"
        : "adapter_observation",
    deterministicSafety: safety,
    reuseBudget,
    acceptance: "not_evaluated",
    trials,
    categories: summarize(trials),
    breakdowns,
    jointBreakdowns,
  };
}
async function main(args) {
  const options = {};
  const allowedOptions = new Set([
    "dataset",
    "adapter",
    "output",
    "settings",
    "timeout-ms",
    "repetitions",
  ]);
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i]?.startsWith("--") || args[i + 1] === undefined)
      throw new Error("Expected --option value");
    const name = args[i].slice(2);
    if (!allowedOptions.has(name) || Object.hasOwn(options, name))
      throw new Error("Invalid option");
    options[name] = args[i + 1];
  }
  if (!options.dataset || !options.adapter || !options.output)
    throw new Error("Required: --dataset --adapter --output");
  const dataset = JSON.parse(await readFile(options.dataset, "utf8"));
  const settings = options.settings ? JSON.parse(await readFile(options.settings, "utf8")) : {};
  if (!dataset || typeof dataset !== "object" || Array.isArray(dataset))
    throw new Error("Invalid configuration");
  const suite = {
    scenarios: dataset.scenarios,
    kind: dataset.kind ?? "live",
    datasetId: dataset.id ?? "unspecified",
    settings,
    timeoutMs: options["timeout-ms"] === undefined ? 30000 : Number(options["timeout-ms"]),
    repetitions: options.repetitions === undefined ? 1 : Number(options.repetitions),
  };
  validateSuite({ ...suite, adapter: () => {} });
  if (
    [options.dataset, options.settings, options.adapter].some(
      (path) => path && resolve(path) === resolve(options.output),
    )
  )
    throw new Error("Output must differ from inputs");
  const output = await open(options.output, "wx");
  let isolationAborted = false;
  try {
    const adapter = (await import(pathToFileURL(resolve(options.adapter)).href)).default;
    const report = await runSuite({ ...suite, adapter });
    isolationAborted = report.abortedReason === "adapter_did_not_settle_after_abort";
    await output.writeFile(JSON.stringify(report, null, 2) + "\n");
  } finally {
    try {
      await output.close();
    } finally {
      if (isolationAborted) process.exit(1);
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv.slice(2)).catch(() => {
    console.error("Benchmark failed: check configuration, dataset and adapter.");
    process.exitCode = 1;
  });
