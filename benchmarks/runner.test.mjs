import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runSuite, summarize } from "./runner.mjs";

test("CLI reserves a new receipt before importing or calling the adapter", () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-cli-test-"));
  try {
    const paths = {
      dataset: join(dir, "dataset.json"),
      settings: join(dir, "settings.json"),
      adapter: join(dir, "adapter.mjs"),
      receipt: join(dir, "existing.json"),
      marker: join(dir, "marker"),
    };
    writeFileSync(
      paths.dataset,
      JSON.stringify({ scenarios: [{ id: "one", category: "nearby" }] }),
    );
    writeFileSync(paths.settings, JSON.stringify({ temperature: "cold" }));
    writeFileSync(paths.receipt, "existing receipt\n");
    writeFileSync(
      paths.adapter,
      `import { appendFileSync } from "node:fs";\n` +
        `appendFileSync(${JSON.stringify(paths.marker)}, "import\\n");\n` +
        `export default async () => { appendFileSync(${JSON.stringify(paths.marker)}, "call\\n"); return { outcome: "correct" }; };\n`,
    );
    const originals = Object.fromEntries(
      ["dataset", "settings", "adapter", "receipt"].map((key) => [key, readFileSync(paths[key])]),
    );
    const run = (output) =>
      spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("./runner.mjs", import.meta.url)),
          "--dataset",
          paths.dataset,
          "--settings",
          paths.settings,
          "--adapter",
          paths.adapter,
          "--output",
          output,
        ],
        { encoding: "utf8" },
      );

    for (const output of [
      paths.dataset,
      paths.settings,
      paths.adapter,
      paths.receipt,
      join(dir, "missing-parent", "receipt.json"),
      dir,
    ]) {
      const result = run(output);
      assert.equal(result.status, 1, `expected allocation failure for ${output}: ${result.stderr}`);
      assert.equal(existsSync(paths.marker), false, `adapter ran for ${output}`);
      for (const [key, bytes] of Object.entries(originals))
        assert.deepEqual(readFileSync(paths[key]), bytes, `${key} changed for ${output}`);
    }

    const missingAdapter = join(dir, "missing-adapter.mjs");
    const missingResult = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./runner.mjs", import.meta.url)),
        "--dataset",
        paths.dataset,
        "--adapter",
        missingAdapter,
        "--output",
        missingAdapter,
      ],
      { encoding: "utf8" },
    );

    for (const extra of [
      ["--unknown", "value"],
      ["--repetition", "2"],
      ["--dataset", paths.dataset],
      ["--repetitions", "9007199254740992"],
    ]) {
      const result = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("./runner.mjs", import.meta.url)),
          "--dataset",
          paths.dataset,
          "--settings",
          paths.settings,
          "--adapter",
          paths.adapter,
          "--output",
          join(dir, "invalid.json"),
          ...extra,
        ],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 1, result.stderr);
      assert.equal(existsSync(paths.marker), false);
      assert.equal(existsSync(join(dir, "invalid.json")), false);
    }
    writeFileSync(paths.settings, "null");
    const invalidSettings = run(join(dir, "invalid-settings.json"));
    assert.equal(invalidSettings.status, 1, invalidSettings.stderr);
    assert.equal(existsSync(paths.marker), false);
    writeFileSync(paths.settings, originals.settings);
    assert.equal(missingResult.status, 1, missingResult.stderr);
    assert.equal(existsSync(missingAdapter), false);

    const output = join(dir, "new-receipt.json");
    const result = run(output);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(paths.marker, "utf8"), "import\ncall\n");
    const report = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(report.trials.length, 1);
    assert.equal(report.trials[0].outcome, "correct");
    assert.equal(statSync(output).isFile(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("visible no-edit observations do not count as successful abstentions", async () => {
  const report = await runSuite({
    scenarios: [
      { id: "visible", category: "abstention" },
      { id: "hidden", category: "abstention" },
      { id: "unknown", category: "abstention" },
    ],
    adapter: async ({ id }) =>
      id === "unknown" ? { outcome: "no_edit" } : { outcome: "no_edit", visible: id === "visible" },
  });
  assert.equal(report.categories.abstention.attempts, 3);
  assert.equal(report.categories.abstention.counts.no_edit, 3);
  assert.equal(report.categories.abstention.unnecessaryVisible, 1);
  assert.equal(report.categories.abstention.successRate, 2 / 3);
});

test("CLI persists timeout evidence and exits when an adapter leaves a live handle", () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-timeout-test-"));
  try {
    const dataset = join(dir, "dataset.json");
    const adapter = join(dir, "adapter.mjs");
    const output = join(dir, "receipt.json");
    const marker = join(dir, "calls");
    writeFileSync(
      dataset,
      JSON.stringify({
        scenarios: [
          { id: "first", category: "nearby" },
          { id: "second", category: "nearby" },
        ],
      }),
    );
    writeFileSync(
      adapter,
      `import { appendFileSync } from "node:fs";\nexport default async ({ id }) => { appendFileSync(${JSON.stringify(marker)}, id + "\\n"); setInterval(() => {}, 1000); return new Promise(() => {}); };\n`,
    );
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./runner.mjs", import.meta.url)),
        "--dataset",
        dataset,
        "--adapter",
        adapter,
        "--output",
        output,
        "--timeout-ms",
        "5",
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    assert.equal(result.error, undefined, `CLI did not exit: ${result.error}`);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(readFileSync(marker, "utf8"), "first\n");
    const report = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(report.trials.length, 1);
    assert.equal(report.trials[0].outcome, "timeout");
    assert.equal(report.abortedReason, "adapter_did_not_settle_after_abort");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI exits after an isolation abort even if receipt writing or closing fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-io-failure-test-"));
  try {
    const dataset = join(dir, "dataset.json");
    const adapter = join(dir, "adapter.mjs");
    const preload = join(dir, "preload.mjs");
    const marker = join(dir, "calls");
    writeFileSync(dataset, JSON.stringify({ scenarios: [{ id: "first", category: "nearby" }] }));
    writeFileSync(
      adapter,
      `import { appendFileSync } from "node:fs";\nexport default async () => { appendFileSync(${JSON.stringify(marker)}, "call\\n"); setInterval(() => {}, 1000); return new Promise(() => {}); };\n`,
    );
    for (const operation of ["writeFile", "close"]) {
      const faultMarker = join(dir, `${operation}-fault`);
      writeFileSync(
        preload,
        `import fs from "node:fs/promises";\nimport { syncBuiltinESMExports } from "node:module";\nimport { writeFileSync } from "node:fs";\nconst open = fs.open;\nfs.open = async (...args) => { const handle = await open(...args); const original = handle.${operation}.bind(handle); handle.${operation} = async (...args) => { writeFileSync(${JSON.stringify(faultMarker)}, "injected"); ${operation === "close" ? "await original(...args);" : ""} throw new Error("injected failure"); }; return handle; };\nsyncBuiltinESMExports();\n`,
      );
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          preload,
          fileURLToPath(new URL("./runner.mjs", import.meta.url)),
          "--dataset",
          dataset,
          "--adapter",
          adapter,
          "--output",
          join(dir, `${operation}.json`),
          "--timeout-ms",
          "5",
        ],
        { encoding: "utf8", timeout: 5000 },
      );
      assert.equal(result.error, undefined, `${operation}: CLI did not exit: ${result.error}`);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(readFileSync(faultMarker, "utf8"), "injected");
    }
    assert.equal(readFileSync(marker, "utf8"), "call\ncall\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all attempts contribute to independent category scores and uncertainty", () => {
  const trials = ["correct", "wrong", "invalid", "failure", "timeout"].map((outcome) => ({
    category: "distant",
    outcome,
  }));
  trials.push(
    ...["no_edit", "correct", "failure"].map((outcome) => ({ category: "abstention", outcome })),
  );
  const result = summarize(trials);
  assert.equal(result.distant.attempts, 5);
  assert.equal(result.distant.successRate, 0.2);
  assert.equal(result.abstention.successRate, 1 / 3);
  assert.equal(result.abstention.counts.no_edit, 1);
  assert.equal(result.nearby.successRate, null);
  assert.ok(result.distant.successInterval95[0] < 0.2 && result.distant.successInterval95[1] > 0.2);
});

test("reports timing distributions, request usage, suppression and safety separately", () => {
  const result = summarize([
    {
      category: "continuation",
      outcome: "correct",
      timings: { triggerToResponse: 100 },
      requests: { foreground: 1, reuse: 0 },
      tokens: { input: 10 },
      suppressed: true,
      visible: false,
      unsafe: false,
      stale: false,
      documentCorrect: true,
    },
    {
      category: "continuation",
      outcome: "wrong",
      timings: { triggerToResponse: 300 },
      requests: { foreground: 1, speculative: 2, retry: 1, reuse: 1 },
      tokens: { input: 20 },
      visible: true,
      unsafe: true,
      stale: true,
      documentCorrect: false,
    },
    { category: "continuation", outcome: "failure", timings: { triggerToResponse: 200 } },
  ]).continuation;
  assert.deepEqual(result.timings.triggerToResponse, { count: 3, p50: 200, p95: 300, expected: 3 });
  assert.deepEqual(result.requests.foreground, { total: 2, observed: 2 });
  assert.deepEqual(result.requests.reuse, { total: 1, observed: 2 });
  assert.deepEqual(result.tokens.input, { total: 30, observed: 2 });
  assert.deepEqual(
    [
      result.suppressed,
      result.visible,
      result.unsafe,
      result.stale,
      result.documentIncorrect,
      result.safetyObserved,
    ],
    [1, 1, 1, 1, 1, 2],
  );
});

test("runner retains errors, invalid responses and timeouts as attempted trials", async () => {
  const scenarios = ["correct", "wrong", "no_edit", "invalid", "failure", "timeout"].map((id) => ({
    id,
    category: "abstention",
  }));
  let aborted = false;
  const report = await runSuite({
    scenarios,
    timeoutMs: 15,
    adapter: async (scenario, { signal }) => {
      if (scenario.id === "failure") throw new Error("secret");
      if (scenario.id === "timeout")
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve({ outcome: "timeout" });
          }),
        );
      return { outcome: scenario.id === "invalid" ? "unrecognized" : scenario.id };
    },
  });
  assert.deepEqual(
    report.trials.map((t) => t.outcome),
    scenarios.map((s) => s.id),
  );
  assert.equal(report.categories.abstention.attempts, 6);
  assert.equal(report.categories.abstention.successRate, 1 / 6);
  assert.equal(aborted, true);
  assert.ok(!JSON.stringify(report).includes("secret"));
});

test("rejects malformed suites before invoking adapter", async () => {
  let calls = 0;
  const adapter = async () => {
    calls++;
    return { outcome: "correct" };
  };
  for (const options of [
    { scenarios: [] },
    {
      scenarios: [
        { id: "a", category: "nearby" },
        { id: "a", category: "distant" },
      ],
    },
    { scenarios: [{ id: "a", category: "unknown" }] },
    { scenarios: [{ id: "a", category: "nearby" }], repetitions: 0 },
    { scenarios: [{ id: "a", category: "nearby" }], timeoutMs: 0 },
    { scenarios: [{ id: "a", category: "nearby" }], settings: null },
  ])
    await assert.rejects(runSuite({ ...options, adapter }));
  assert.equal(calls, 0);
});

test("refusals and truncated responses are not abstentions, and visible suggestions are counted", async () => {
  const scenarios = ["no_edit", "refusal", "truncated"].map((id) => ({
    id,
    category: "abstention",
  }));
  const report = await runSuite({
    scenarios,
    adapter: async ({ id }) => ({
      outcome: id,
      visible: id === "refusal",
      suppressed: id === "truncated",
    }),
  });
  assert.equal(report.categories.abstention.successRate, 1 / 3);
  assert.equal(report.categories.abstention.counts.refusal, 1);
  assert.equal(report.categories.abstention.counts.truncated, 1);
  assert.equal(report.categories.abstention.unnecessaryVisible, 1);
  assert.equal(report.categories.abstention.suppressed, 1);
  assert.equal(report.categories.abstention.visibleObserved, 3);
  assert.equal(report.categories.abstention.suppressedObserved, 3);
});

test("joint strata retain timeouts and output excludes arbitrary metadata", async () => {
  const dimensions = { temperature: "cold", length: "multiline", secret: "sensitive content" };
  const scenarios = [
    { id: "first", category: "distant", dimensions, source: "private source" },
    { id: "second", category: "distant", dimensions },
  ];
  const report = await runSuite({
    scenarios,
    timeoutMs: 15,
    adapter: async ({ id }, { signal }) => {
      if (id === "second")
        return new Promise((resolve) =>
          signal.addEventListener("abort", () =>
            resolve({ outcome: "correct", requests: { foreground: 1 } }),
          ),
        );
      return {
        outcome: "correct",
        dimensions: { temperature: "warm" },
        timings: { triggerToResponse: 100, secret: 10 },
        secret: "private output",
      };
    },
  });
  const group =
    report.jointBreakdowns[JSON.stringify({ length: "multiline", temperature: "cold" })].distant;
  assert.equal(group.attempts, 2);
  assert.equal(group.counts.timeout, 1);
  assert.equal(group.successRate, 0.5);
  assert.equal(report.trials[1].requests.foreground, 1);
  assert.deepEqual(report.trials[0].timings, { triggerToResponse: 100 });
  assert.ok(!JSON.stringify(report).includes("private"));
  assert.ok(!JSON.stringify(report).includes("sensitive content"));
});

test("deterministic safety and reuse verdicts require explicit evidence", async () => {
  const scenarios = [{ id: "reuse", category: "continuation", requiresReuseCheck: true }];
  const run = (observation) =>
    runSuite({ scenarios, kind: "deterministic", adapter: async () => observation });
  const safe = {
    outcome: "correct",
    unsafe: false,
    stale: false,
    documentCorrect: true,
    requests: { reuse: 0 },
    reuseSucceeded: true,
  };
  const pass = await run(safe);
  assert.equal(pass.deterministicSafety, "pass");
  assert.equal(pass.reuseBudget, "pass");
  const fail = await run({ ...safe, stale: true, requests: { reuse: 1 } });
  assert.equal(fail.deterministicSafety, "fail");
  assert.equal(fail.reuseBudget, "fail");
  const missing = await run({ outcome: "failure" });
  assert.equal(missing.deterministicSafety, "incomplete");
  assert.equal(missing.reuseBudget, "incomplete");
  const ordinary = await runSuite({
    scenarios: [{ id: "live", category: "nearby" }],
    adapter: async () => safe,
  });
  assert.equal(ordinary.deterministicSafety, "not_applicable");
  assert.equal(ordinary.reuseBudget, "not_applicable");
});

test("labels controlled evidence and records actual run settings in strata", async () => {
  const adapter = async () => ({ outcome: "correct" });
  adapter.evidenceSource = "controlled_fixture";
  const report = await runSuite({
    scenarios: [
      { id: "one", category: "nearby", dimensions: { temperature: "warm", anticipation: "on" } },
    ],
    adapter,
    settings: { temperature: "cold", anticipation: "off" },
  });
  assert.equal(report.evidenceSource, "controlled_fixture");
  assert.equal(report.trials[0].dimensions.temperature, "cold");
  assert.equal(report.trials[0].dimensions.anticipation, "off");
  assert.equal(report.breakdowns.temperature.cold.nearby.attempts, 1);
  const other = await runSuite({
    scenarios: [{ id: "one", category: "nearby" }],
    adapter: async () => ({ outcome: "correct" }),
  });
  assert.equal(other.evidenceSource, "adapter_observation");
});

test("stops further trials when an aborted adapter never settles", async () => {
  let calls = 0;
  const report = await runSuite({
    scenarios: [
      { id: "first", category: "nearby" },
      { id: "second", category: "nearby" },
    ],
    timeoutMs: 5,
    adapter: async () => {
      calls++;
      return new Promise(() => {});
    },
  });
  assert.equal(calls, 1);
  assert.equal(report.trials[0].outcome, "timeout");
  assert.equal(report.abortedReason, "adapter_did_not_settle_after_abort");
});

test("waits for asynchronous abort cleanup before starting the next trial and retains telemetry", async () => {
  const events = [];
  const report = await runSuite({
    scenarios: [
      { id: "first", category: "nearby" },
      { id: "second", category: "nearby" },
    ],
    timeoutMs: 10,
    adapter: async ({ id }, { signal }) => {
      events.push(`start-${id}`);
      if (id === "second") return { outcome: "correct" };
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => {
          setTimeout(() => {
            events.push("cleanup-first");
            resolve({
              outcome: "correct",
              requests: { foreground: 1 },
              timings: { triggerToResponse: 42 },
            });
          }, 10);
        }),
      );
    },
  });
  assert.deepEqual(events, ["start-first", "cleanup-first", "start-second"]);
  assert.equal(report.trials[0].outcome, "timeout");
  assert.deepEqual(report.trials[0].requests, { foreground: 1 });
  assert.deepEqual(report.trials[0].timings, { triggerToResponse: 42 });
  assert.equal(report.trials[1].outcome, "correct");
});

test("stops further trials if the adapter rejects after abort", async () => {
  let calls = 0;
  const report = await runSuite({
    scenarios: [
      { id: "first", category: "nearby" },
      { id: "second", category: "nearby" },
    ],
    timeoutMs: 10,
    adapter: async (_scenario, { signal }) => {
      calls++;
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("cleanup failed"))),
      );
    },
  });
  assert.equal(calls, 1);
  assert.equal(report.trials[0].outcome, "timeout");
  assert.ok(report.abortedReason);
  assert.ok(!JSON.stringify(report).includes("cleanup failed"));
});
