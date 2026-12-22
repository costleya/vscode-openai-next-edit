import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./compare.mjs", import.meta.url));
const secret = "test-secret-must-not-be-recorded";

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, OPENAI_API_KEY: secret },
  });
}

for (const mode of ["model", "prompt"]) {
  test(`offline ${mode} comparison runs paired cases through serialized variants`, () => {
    const dir = mkdtempSync(join(tmpdir(), "compare-offline-"));
    try {
      const output = join(dir, "results");
      const [a, b] = mode === "model" ? ["model-alpha", "model-beta"] : ["baseline", "concise"];
      const result = run([
        "--mode",
        mode,
        "--a",
        a,
        "--b",
        b,
        "--repetitions",
        "2",
        "--output",
        output,
      ]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      const reportText = readFileSync(join(output, "report.json"), "utf8");
      const report = JSON.parse(reportText);
      assert.equal(report.mode, mode);
      assert.equal(report.live, false);
      assert.equal(report.repetitions, 2);
      const dataset = JSON.parse(
        readFileSync(new URL("./datasets/calibration.json", import.meta.url), "utf8"),
      );
      assert.equal(report.cases.length, dataset.scenarios.length * 2);
      assert.deepEqual(
        report.cases.map(({ id, category, iteration }) => ({ id, category, iteration })),
        dataset.scenarios.flatMap(({ id, category }) =>
          [0, 1].map((iteration) => ({ id, category, iteration })),
        ),
      );
      const ids = new Map();
      const continuationCases = new Set([
        "cal-continuation-01",
        "cal-continuation-02",
        "cal-abstain-02",
      ]);
      for (const pair of report.cases) {
        ids.set(pair.id, [...(ids.get(pair.id) ?? []), pair.iteration]);
        for (const key of ["a", "b"]) {
          const attempt = pair[key];
          assert.equal(
            attempt.route,
            continuationCases.has(pair.id) ? "continuation" : "next-edit",
          );
          assert.ok(
            ["edit", "abstention", "failure", "suppression", "invalid"].includes(attempt.status),
          );
          assert.ok(["correct", "wrong", "unjudged"].includes(attempt.quality));
          assert.ok(attempt.request, `${pair.id} ${key} did not reach transport`);
          assert.match(attempt.request.promptRevision, /^sha256:[a-f0-9]{64}$/);
          assert.ok(Number.isFinite(attempt.latencyMs) && attempt.latencyMs >= 0);
          if (attempt.status === "edit") {
            assert.match(attempt.diff, /^diffs\/[^/]+\.diff$/);
            const content = readFileSync(join(output, attempt.diff), "utf8");
            assert.match(content, /^--- a\/active\.ts\n\+\+\+ b\/active\.ts\n/m);
            assert.match(content, /^[-+](?![-+]).+/m);
            assert.equal(statSync(join(output, attempt.diff)).mode & 0o077, 0);
          } else assert.equal(attempt.diff, null);
        }
        if (mode === "model") {
          assert.equal(pair.a.request.model, a);
          assert.equal(pair.b.request.model, b);
          assert.equal(pair.a.request.promptRevision, pair.b.request.promptRevision);
        } else {
          assert.equal(pair.a.request.model, pair.b.request.model);
          assert.notEqual(pair.a.request.promptRevision, pair.b.request.promptRevision);
        }
      }
      for (const iterations of ids.values()) assert.deepEqual(iterations, [0, 1]);
      for (const id of ids.keys()) {
        const pairs = report.cases.filter((pair) => pair.id === id);
        assert.deepEqual(
          new Set(pairs.map((pair) => pair.order.join(","))),
          new Set(["a,b", "b,a"]),
        );
      }
      for (const key of ["a", "b"]) {
        const attempts = report.cases.map((pair) => pair[key]);
        const aggregate = report.aggregates[key];
        for (const status of ["edit", "abstention", "failure", "suppression", "invalid"])
          assert.equal(
            aggregate.counts[status],
            attempts.filter((attempt) => attempt.status === status).length,
          );
        assert.equal(
          aggregate.latency.count,
          attempts.filter((attempt) => Number.isFinite(attempt.latencyMs)).length,
        );
        assert.ok(Number.isFinite(aggregate.latency.p50));
        assert.ok(Number.isFinite(aggregate.latency.p95));
        for (const status of ["edit", "abstention", "failure", "suppression"])
          assert.ok(
            attempts.some((attempt) => attempt.status === status),
            `missing ${status}`,
          );
        assert.ok(
          attempts.some(
            (attempt) => attempt.status === "abstention" && attempt.quality === "correct",
          ),
        );
        assert.ok(
          attempts.some(
            (attempt) => attempt.status === "failure" && attempt.quality === "unjudged",
          ),
        );
      }
      const edit = report.cases.find((pair) => pair.id === "cal-continuation-01").a;
      assert.equal(edit.status, "edit");
      assert.equal(edit.quality, "correct");
      assert.match(readFileSync(join(output, edit.diff), "utf8"), /^\+.*Math\.min\(value, max\);/m);
      const nearby = report.cases.find((pair) => pair.id === "cal-nearby-01").a;
      assert.equal(nearby.status, "edit");
      assert.equal(nearby.quality, "correct");
      assert.match(readFileSync(join(output, nearby.diff), "utf8"), /^\+.*if \(count === 0\)/m);
      assert.equal(statSync(output).mode & 0o077, 0);
      assert.equal(statSync(join(output, "report.json")).mode & 0o077, 0);
      assert.ok(!`${reportText}${result.stdout}${result.stderr}`.includes(secret));
      assert.ok(!reportText.includes("Math.min(value"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("injected transport sees the serialized variants and inherited credential", () => {
  const dir = mkdtempSync(join(tmpdir(), "compare-transport-"));
  try {
    const script = `
      import assert from "node:assert/strict";
      import { createHash } from "node:crypto";
      import { runComparison } from ${JSON.stringify(new URL("./compare.mjs", import.meta.url).href)};
      for (const mode of ["model", "prompt"]) {
        const seen = [];
        const bodies = [];
        const report = await runComparison({ mode, a: mode === "model" ? "alpha" : "baseline", b: mode === "model" ? "beta" : "concise", repetitions: 1, output: ${JSON.stringify(dir)} + "/" + mode, live: true, fetch: async (_url, init) => {
          const body = JSON.parse(init.body);
          bodies.push(body);
          assert.equal(init.headers.Authorization, "Bearer " + process.env.OPENAI_API_KEY);
          seen.push({ model: body.model, promptRevision: "sha256:" + createHash("sha256").update(body.instructions).digest("hex") });
          const text = body.text.format ? JSON.stringify({ edit: null }) : "<|no_completion|>";
          return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] }] });
        }});
        assert.equal(seen.length, report.cases.length * 2);
        assert.deepEqual(seen, report.cases.flatMap(pair => pair.order.map(key => pair[key].request)));
        for (let i = 0; i < seen.length; i += 2) {
          const pair = report.cases[i / 2];
          const first = pair[pair.order[0]].request;
          const second = pair[pair.order[1]].request;
          assert.deepEqual(bodies[i].input, bodies[i + 1].input);
          if (pair.a.route === "continuation") {
            assert.equal(pair.a.status, "abstention");
            assert.equal(pair.b.status, "abstention");
          }
          if (mode === "model") {
            assert.equal(pair.a.request.model, "alpha"); assert.equal(pair.b.request.model, "beta");
            assert.equal(first.promptRevision, second.promptRevision);
            assert.equal(bodies[i].instructions, bodies[i + 1].instructions);
          } else {
            assert.equal(first.model, second.model);
            assert.notEqual(first.promptRevision, second.promptRevision);
            const baseline = bodies[i + pair.order.indexOf("a")].instructions;
            const concise = bodies[i + pair.order.indexOf("b")].instructions;
            assert.equal(concise, baseline + " Prefer the smallest useful change.");
          }
        }
      }
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, OPENAI_API_KEY: secret },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(secret));
    for (const mode of ["model", "prompt"])
      assert.ok(!readFileSync(join(dir, mode, "report.json"), "utf8").includes(secret));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejected transport retains dispatch identity without a response latency", () => {
  const dir = mkdtempSync(join(tmpdir(), "compare-rejection-"));
  try {
    const script = `
      import assert from "node:assert/strict";
      import { runComparison } from ${JSON.stringify(new URL("./compare.mjs", import.meta.url).href)};
      let calls = 0;
      const report = await runComparison({ mode: "model", a: "alpha", b: "beta", repetitions: 1, output: ${JSON.stringify(join(dir, "results"))}, live: true, fetch: async () => { calls++; throw new Error("private transport detail"); } });
      assert.equal(calls, report.cases.length * 2);
      for (const pair of report.cases) for (const key of ["a", "b"]) {
        assert.equal(pair[key].status, "failure");
        assert.equal(pair[key].request.model, key === "a" ? "alpha" : "beta");
        assert.match(pair[key].request.promptRevision, /^sha256:[a-f0-9]{64}$/);
        assert.equal(pair[key].latencyMs, null);
      }
      assert.equal(report.aggregates.a.latency.count, 0);
      assert.equal(report.aggregates.b.latency.count, 0);
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, OPENAI_API_KEY: secret },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    const report = readFileSync(join(dir, "results", "report.json"), "utf8");
    assert.ok(!`${report}${result.stdout}${result.stderr}`.includes(secret));
    assert.ok(!report.includes("private transport detail"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rejected response body retains dispatch identity without a response latency", () => {
  const dir = mkdtempSync(join(tmpdir(), "compare-body-error-"));
  try {
    const script = `
      import assert from "node:assert/strict";
      import { runComparison } from ${JSON.stringify(new URL("./compare.mjs", import.meta.url).href)};
      let calls = 0;
      const report = await runComparison({ mode: "model", a: "alpha", b: "beta", repetitions: 1, output: ${JSON.stringify(join(dir, "results"))}, live: true, fetch: async () => {
        calls++;
        return new Response(new ReadableStream({ start(controller) { controller.error(new Error("private stream failure")); } }), { status: 200 });
      } });
      assert.equal(calls, report.cases.length * 2);
      for (const pair of report.cases) for (const key of ["a", "b"]) {
        assert.equal(pair[key].status, "failure");
        assert.equal(pair[key].providerStatus, "transport_error");
        assert.equal(pair[key].request.model, key === "a" ? "alpha" : "beta");
        assert.match(pair[key].request.promptRevision, /^sha256:[a-f0-9]{64}$/);
        assert.equal(pair[key].latencyMs, null);
      }
      assert.equal(report.aggregates.a.latency.count, 0);
      assert.equal(report.aggregates.b.latency.count, 0);
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, OPENAI_API_KEY: secret },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    const report = readFileSync(join(dir, "results", "report.json"), "utf8");
    assert.ok(!`${report}${result.stdout}${result.stderr}`.includes(secret));
    assert.ok(!report.includes("private stream failure"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unsettled transport aborts the comparison and preserves the partial attempt", () => {
  const dir = mkdtempSync(join(tmpdir(), "compare-timeout-"));
  try {
    const script = `
      import assert from "node:assert/strict";
      import { runComparison } from ${JSON.stringify(new URL("./compare.mjs", import.meta.url).href)};
      let calls = 0;
      const report = await runComparison({ mode: "model", a: "alpha", b: "beta", repetitions: 2, output: ${JSON.stringify(join(dir, "results"))}, live: true, timeoutMs: 10, fetch: () => { calls++; return new Promise(() => {}); } });
      assert.equal(calls, 1);
      assert.equal(report.abortedReason, "adapter_did_not_settle_after_abort");
      assert.equal(report.cases.length, 1);
      assert.equal(report.cases[0].a.status, "failure");
      assert.equal(report.cases[0].a.providerStatus, "timeout");
      assert.equal(report.cases[0].a.route, "continuation");
      assert.equal(report.cases[0].a.request.model, "alpha");
      assert.match(report.cases[0].a.request.promptRevision, /^sha256:[a-f0-9]{64}$/);
      assert.equal(report.cases[0].a.latencyMs, null);
      assert.equal(report.cases[0].b, undefined);
      assert.equal(report.aggregates.a.latency.count, 0);
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, OPENAI_API_KEY: secret },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(readFileSync(join(dir, "results", "report.json"), "utf8"));
    assert.equal(report.abortedReason, "adapter_did_not_settle_after_abort");
    assert.equal(report.cases[0].a.request.model, "alpha");
    assert.deepEqual(readdirSync(join(dir, "results", "diffs")), []);
    assert.ok(!JSON.stringify(report).includes(secret));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("comparison rejects invalid arguments and preserves an existing output directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "compare-cli-"));
  try {
    const existing = join(dir, "existing");
    // A regular file also exercises the exclusive output allocation boundary.
    writeFileSync(existing, "preserve me\n");
    const valid = ["--mode", "model", "--a", "model-a", "--b", "model-b", "--repetitions", "1"];
    const result = run([...valid, "--output", existing]);
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(existing, "utf8"), "preserve me\n");
    const missingValueOutput = join(dir, "missing-value");
    const missingValue = run([
      "--mode",
      "model",
      "--a",
      "--live",
      "--b",
      "model-b",
      "--repetitions",
      "1",
      "--output",
      missingValueOutput,
    ]);
    assert.notEqual(missingValue.status, 0);
    assert.equal(existsSync(missingValueOutput), false);

    for (const extra of [
      ["--unknown", "value"],
      ["--repetitions", "0"],
      ["--repetitions", "9007199254740992"],
      ["--mode", "unknown"],
    ]) {
      const output = join(dir, `invalid-${extra[0].slice(2)}-${extra[1]}`);
      const invalid = run([...valid, "--output", output, ...extra]);
      assert.notEqual(invalid.status, 0, `${extra}: ${invalid.stderr}`);
      assert.equal(existsSync(output), false);
      assert.ok(!`${invalid.stdout}${invalid.stderr}`.includes(secret));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
