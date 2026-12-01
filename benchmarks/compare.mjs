import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runSuite } from "./runner.mjs";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]s$/.test(specifier)) {
      try {
        return nextResolve(`${specifier}.ts`, context);
      } catch (error) {
        if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
        return nextResolve(`${specifier}/index.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  },
});
let modules;
try {
  modules = await Promise.all([
    import("../src/context/index.ts"),
    import("../src/history/index.ts"),
    import("../src/routing/index.ts"),
    import("../src/completion/index.ts"),
    import("../src/edits/index.ts"),
    import("../src/provider/index.ts"),
  ]);
} finally {
  hooks.deregister();
}
const [
  { collectContext },
  { HistoryTracker },
  { chooseIntent },
  { requestCompletionResult },
  { generateNextEdit },
  { createModelProvider },
] = modules;
const dataset = JSON.parse(
  await readFile(new URL("./datasets/calibration.json", import.meta.url), "utf8"),
);
const setups = JSON.parse(
  await readFile(new URL("./client-calibration.json", import.meta.url), "utf8"),
);
const root = "file:///benchmark/";
const uri = (name) => new URL(name, root).href;
const concise = " Prefer the smallest useful change.";
const hash = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

async function prepare(scenario) {
  const setup = setups[scenario.id];
  const entries = Object.entries(scenario.files);
  const initial = new Map(entries);
  for (const event of [...setup.events].reverse()) {
    if (initial.get(event.file) !== event.after) throw new Error("Invalid scenario history");
    initial.set(event.file, event.before);
  }
  const tracker = new HistoryTracker();
  for (const [name, text] of initial) tracker.open(uri(name), text);
  for (const event of setup.events) {
    tracker.record({
      fileId: uri(event.file),
      changes: event.changes,
      afterText: event.after,
      ...(event.origin ? { origin: event.origin } : {}),
    });
    const last = tracker.getRecords().at(-1);
    if (!last || last.beforeText !== event.before || last.afterText !== event.after)
      throw new Error("Invalid scenario history");
  }
  const text = scenario.files[setup.activeFile];
  const snapshot = {
    uri: uri(setup.activeFile),
    text,
    cursor: setup.cursor,
    selection: { start: setup.cursor, end: setup.cursor },
    version: 1,
  };
  const context = await collectContext({
    getActive: () => snapshot,
    getOpenDocuments: () => entries.map(([name, value]) => ({ uri: uri(name), text: value })),
    getRoots: () => [root],
    getExclusions: () => [],
    getGitContextState: async () => "existing",
    getRecent: () => [],
    setRecent: () => {},
    getDiagnostics: () => [],
  });
  if (!context) throw new Error("Context unavailable");
  return { snapshot, context, history: tracker.getRecords() };
}

function offlineResponse(scenario, intent) {
  if (scenario.id === "cal-nearby-02") return new Response("", { status: 500 });
  let text;
  if (intent === "continuation")
    text = JSON.stringify({
      edit:
        scenario.id === "cal-continuation-01"
          ? { before: "Math.min(value,", replacement: "Math.min(value, max);" }
          : null,
    });
  else if (scenario.id === "cal-nearby-01")
    text = JSON.stringify({
      edit: {
        kind: "edit",
        anchor: "if (items.length === 0)",
        occurrence: 0,
        replacement: "if (count === 0)",
      },
    });
  else if (scenario.id === "cal-distant-01")
    text = JSON.stringify({
      edit: {
        kind: "edit",
        anchor: "const mode = 'compact';",
        occurrence: 0,
        replacement: "const mode = 'compact';",
      },
    });
  else text = JSON.stringify({ edit: null });
  return Response.json({
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text }],
      },
    ],
  });
}

function diff(before, after) {
  const lines = (value, prefix) =>
    value
      .split("\n")
      .map((line, index, all) =>
        index === all.length - 1 && !line
          ? null
          : `${prefix}${line}${index === all.length - 1 ? "\n\\ No newline at end of file" : ""}`,
      )
      .filter((line) => line !== null);
  const oldLines = lines(before, "");
  const newLines = lines(after, "");
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  )
    prefix++;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]
  )
    suffix++;
  const start = Math.max(0, prefix - 3);
  const contextEnd = Math.min(suffix, 3);
  const oldEnd = oldLines.length - suffix;
  const newEnd = newLines.length - suffix;
  const oldCount = oldEnd + contextEnd - start;
  const newCount = newEnd + contextEnd - start;
  return [
    "--- a/active.ts",
    "+++ b/active.ts",
    `@@ -${oldCount ? start + 1 : start},${oldCount} +${newCount ? start + 1 : start},${newCount} @@`,
    ...oldLines.slice(start, prefix).map((line) => ` ${line}`),
    ...oldLines.slice(prefix, oldEnd).map((line) => `-${line}`),
    ...newLines.slice(prefix, newEnd).map((line) => `+${line}`),
    ...oldLines.slice(oldEnd, oldEnd + contextEnd).map((line) => ` ${line}`),
    "",
  ].join("\n");
}
function summary(cases, key) {
  const attempts = cases.map((item) => item[key]).filter(Boolean);
  const values = attempts
    .map((item) => item.latencyMs)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const percentile = (p) => (values.length ? values[Math.ceil(values.length * p) - 1] : null);
  return {
    counts: Object.fromEntries(
      ["edit", "abstention", "failure", "suppression", "invalid"].map((status) => [
        status,
        attempts.filter((item) => item.status === status).length,
      ]),
    ),
    latency: { count: values.length, p50: percentile(0.5), p95: percentile(0.95) },
  };
}

function judgeEdit(id, before, after) {
  const transforms = {
    "cal-continuation-01": ["Math.min(value,", "Math.min(value, max);"],
    "cal-nearby-01": ["if (items.length === 0)", "if (count === 0)"],
    "cal-nearby-02": [/user\.displayName/g, "user.fullName"],
    "cal-distant-01": [/fetchPage\(\s*'\/items',\s*1\s*\)/, "fetchPage('/items', 1, pageSize)"],
    "cal-distant-02": ["limitFor(role)", "limitFor(policy, role)"],
  };
  const transform = transforms[id];
  if (!transform) return "unjudged";
  const expected = before.replace(...transform);
  return expected !== before && after === expected ? "correct" : "unjudged";
}

export async function runComparison({
  mode,
  a,
  b,
  repetitions,
  output,
  live = false,
  fetch: injectedFetch,
  timeoutMs = 30000,
} = {}) {
  if (
    !["model", "prompt"].includes(mode) ||
    !a ||
    !b ||
    a === b ||
    !Number.isSafeInteger(repetitions) ||
    repetitions < 1 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647 ||
    !output ||
    (mode === "prompt" && ![a, b].every((v) => ["baseline", "concise"].includes(v)))
  )
    throw new Error("Invalid comparison configuration");
  if (live && !injectedFetch && !process.env.OPENAI_API_KEY)
    throw new Error("OPENAI_API_KEY is required for live mode");
  await mkdir(output, { mode: 0o700 });
  await mkdir(resolve(output, "diffs"), { mode: 0o700 });
  const variants = Object.fromEntries(
    [
      ["a", a],
      ["b", b],
    ].map(([key, value]) => [
      key,
      {
        model: mode === "model" ? value : "gpt-6-luna",
        prompt: mode === "prompt" ? value : "baseline",
      },
    ]),
  );
  const cases = [];
  let abortedReason = null;
  // Preserve the candidate's post-trigger snapshots without changing the shared dataset.
  const scenarios = dataset.scenarios.map((scenario) => {
    if (scenario.id === "cal-continuation-02")
      return {
        ...scenario,
        files: { ...scenario.files, "active.ts": setups[scenario.id].events[0].after },
      };
    if (scenario.id === "cal-abstain-02")
      return {
        ...scenario,
        files: { ...scenario.files, "other.ts": setups[scenario.id].events[0].after },
      };
    return scenario;
  });
  outer: for (const [scenarioIndex, scenario] of scenarios.entries())
    for (let iteration = 0; iteration < repetitions; iteration++) {
      const order = (scenarioIndex + iteration) % 2 ? ["b", "a"] : ["a", "b"];
      const pair = { id: scenario.id, category: scenario.category, iteration, order };
      for (const key of order) {
        const variant = variants[key];
        let observation;
        let requestEvidence = null;
        let route = null;
        let rawDiff;
        const adapter = async (current, { signal }) => {
          const prepared = await prepare(current);
          const { snapshot, context, history } = prepared;
          const intent = chooseIntent({
            fileId: snapshot.uri,
            text: snapshot.text,
            selection: { anchor: snapshot.cursor, active: snapshot.cursor },
            history,
          });
          route = intent;
          let expectedInstructions,
            started,
            latencyMs,
            providerStatus,
            responseObserved = false;
          let pending;
          let mismatch = false;
          const provider = createModelProvider({
            model: variant.model,
            getApiKey: () => (live ? (process.env.OPENAI_API_KEY ?? "injected") : "offline"),
            fetch: async (url, init) => {
              const body = JSON.parse(init.body);
              if (body.model !== variant.model || body.instructions !== expectedInstructions) {
                mismatch = true;
                throw new Error("Serialized variant mismatch");
              }
              requestEvidence = { model: body.model, promptRevision: hash(body.instructions) };
              started = performance.now();
              pending = Promise.resolve().then(() =>
                injectedFetch
                  ? injectedFetch(url, init)
                  : live
                    ? globalThis.fetch(url, init)
                    : offlineResponse(current, intent),
              );
              const response = await pending;
              responseObserved = true;
              const json = response.json.bind(response);
              response.json = () => {
                pending = Promise.resolve().then(json);
                return pending;
              };
              return response;
            },
          });
          const observed = {
            request: async (input, requestSignal) => {
              const request = {
                ...input,
                instructions: input.instructions + (variant.prompt === "concise" ? concise : ""),
              };
              expectedInstructions = request.instructions;
              const result = await provider.request(request, requestSignal);
              if (
                responseObserved &&
                started !== undefined &&
                !["cancelled", "timeout", "transport_error"].includes(result.status)
              )
                latencyMs = performance.now() - started;
              providerStatus = mismatch ? "variant_mismatch" : result.status;
              return result;
            },
          };
          const result =
            intent === "continuation"
              ? await requestCompletionResult(
                  { ...context, languageId: "typescript" },
                  observed,
                  signal,
                )
              : await generateNextEdit(prepared, observed, signal);
          // The provider settles promptly on abort, but an injected transport or body may not.
          // Keep the adapter alive so runSuite can enforce its isolation grace period.
          if ((signal.aborted || ["timeout", "cancelled"].includes(providerStatus)) && pending)
            await pending.catch(() => {});
          const status =
            result.status === "no_edit"
              ? "abstention"
              : result.status === "suppressed"
                ? "suppression"
                : result.status === "provider_failure"
                  ? "failure"
                  : result.status;
          let diffPath = null;
          let editQuality = "unjudged";
          if (status === "edit") {
            const edit =
              intent === "continuation"
                ? { start: result.edit.offset, end: result.edit.offset, text: result.edit.text }
                : result.edit;
            if (
              !Number.isSafeInteger(edit.start) ||
              !Number.isSafeInteger(edit.end) ||
              edit.start < 0 ||
              edit.end < edit.start ||
              edit.end > snapshot.text.length ||
              (edit.expectedText !== undefined &&
                snapshot.text.slice(edit.start, edit.end) !== edit.expectedText)
            )
              throw new Error("Invalid materialized edit");
            const after =
              snapshot.text.slice(0, edit.start) + edit.text + snapshot.text.slice(edit.end);
            editQuality = judgeEdit(scenario.id, snapshot.text, after);
            diffPath = `diffs/${scenario.id}-${iteration}-${key}.diff`;
            rawDiff = diff(snapshot.text, after);
          }
          const quality =
            scenario.category === "abstention" && status === "abstention"
              ? "correct"
              : scenario.category === "abstention" && status === "edit"
                ? "wrong"
                : editQuality;
          observation = {
            status,
            quality,
            latencyMs: latencyMs ?? null,
            diff: diffPath,
            request: requestEvidence,
            providerStatus: providerStatus ?? null,
            route: intent,
          };
          return {
            outcome:
              status === "abstention" ? "no_edit" : status === "failure" ? "failure" : "invalid",
            ...(status === "suppression" ? { suppressed: true } : {}),
            ...(latencyMs === undefined ? {} : { timings: { dispatchToResponse: latencyMs } }),
          };
        };
        const result = await runSuite({
          scenarios: [scenario],
          adapter,
          repetitions: 1,
          datasetId: dataset.id,
          timeoutMs,
        });
        pair[key] =
          result.trials[0]?.outcome === "timeout"
            ? {
                status: "failure",
                quality: "unjudged",
                latencyMs: null,
                diff: null,
                request: requestEvidence,
                providerStatus: "timeout",
                route,
              }
            : (observation ?? {
                status: "failure",
                quality: "unjudged",
                latencyMs: null,
                diff: null,
                request: requestEvidence,
                providerStatus: result.trials[0]?.outcome ?? "failure",
                route,
              });
        if (pair[key].diff && rawDiff !== undefined) {
          await writeFile(resolve(output, pair[key].diff), rawDiff, { mode: 0o600, flag: "wx" });
        }
        if (result.abortedReason) {
          abortedReason = result.abortedReason;
          cases.push(pair);
          break outer;
        }
      }
      cases.push(pair);
    }
  const report = {
    version: 1,
    mode,
    live,
    datasetId: dataset.id,
    repetitions,
    abortedReason,
    variants,
    cases,
    aggregates: { a: summary(cases, "a"), b: summary(cases, "b") },
  };
  await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  return report;
}

async function main(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (name === "--live") {
      if (options.live) throw new Error("Duplicate option");
      options.live = true;
      continue;
    }
    if (
      !["--mode", "--a", "--b", "--repetitions", "--output"].includes(name) ||
      Object.hasOwn(options, name.slice(2)) ||
      !args[i + 1] ||
      args[i + 1].startsWith("--")
    )
      throw new Error("Invalid option");
    options[name.slice(2)] = args[++i];
  }
  options.repetitions = Number(options.repetitions);
  const report = await runComparison(options);
  if (report.abortedReason) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv.slice(2)).catch(() => {
    console.error("Comparison failed: check configuration, output directory and credentials.");
    process.exitCode = 1;
  });
