import * as fs from "node:fs";
import * as path from "node:path";
import type * as VSCode from "vscode";

type Report = {
  trials?: Trial[];
  mode?: string;
  status?: string;
  acceptance?: string;
  expectedTrials?: number;
  completedTrials?: number;
  dispatches?: number;
};
type Trial = Record<string, unknown>;
function safeReport(report: Report) {
  const validNumber = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const trialEnums = {
    category: new Set(["continuation", "nearby", "distant", "abstention"]),
    outcome: new Set([
      "correct",
      "wrong",
      "no_edit",
      "invalid",
      "failure",
      "timeout",
      "refusal",
      "truncated",
      "suppressed",
    ]),
  };
  const trials = Array.isArray(report?.trials)
    ? report.trials.map((trial) => {
        const safe: Record<string, unknown> = {};
        if (
          typeof trial.id === "string" &&
          /^cal-(continuation|nearby|distant|abstain)-0[12]$/.test(trial.id)
        )
          safe.id = trial.id;
        for (const [key, values] of Object.entries(trialEnums))
          if (typeof trial[key] === "string" && values.has(trial[key] as string))
            safe[key] = trial[key];
        if (validNumber(trial.iteration)) safe.iteration = trial.iteration;
        for (const key of [
          "adapterOutcomeValid",
          "suppressed",
          "visible",
          "unsafe",
          "stale",
          "documentCorrect",
          "reuseSucceeded",
          "scenarioCompleted",
        ])
          if (typeof trial[key] === "boolean") safe[key] = trial[key];
        for (const [key, fields] of Object.entries({
          timings: [
            "triggerToDispatch",
            "triggerToResponse",
            "triggerToHandoff",
            "scopeToDispatch",
            "scopeToResponse",
            "scopeToHandoff",
            "dispatchToResponse",
            "triggerToSessionSettled",
          ],
          requests: ["foreground", "speculative", "sessionCallbacks"],
          tokens: ["input", "output", "cached"],
        })) {
          const values: Record<string, number> = {};
          const source = trial[key];
          if (!source || typeof source !== "object") continue;
          const fieldsSource = source as Record<string, unknown>;
          for (const field of fields)
            if (
              typeof fieldsSource[field] === "number" &&
              Number.isFinite(fieldsSource[field]) &&
              (fieldsSource[field] as number) >= 0
            )
              values[field] = fieldsSource[field] as number;
          if (Object.keys(values).length) safe[key] = values;
        }
        return safe;
      })
    : [];
  const valid =
    report?.mode === "controlled" &&
    report?.status === "completed" &&
    report?.acceptance === "not_evaluated" &&
    report?.expectedTrials === 16 &&
    report?.completedTrials === 16 &&
    report?.dispatches === 0 &&
    trials.length === 16;
  return {
    status: valid ? "completed" : "incomplete",
    mode: report?.mode === "controlled" ? "controlled" : "unexpected",
    expectedTrials: validNumber(report?.expectedTrials) ? report.expectedTrials : null,
    completedTrials: validNumber(report?.completedTrials) ? report.completedTrials : null,
    dispatches: validNumber(report?.dispatches) ? report.dispatches : null,
    acceptance: report?.acceptance === "not_evaluated" ? "not_evaluated" : "unexpected",
    benchmarkStatus:
      typeof report?.status === "string" && ["completed", "stopped"].includes(report.status)
        ? report.status
        : "unexpected",
    trials,
  };
}
export const run = async (vscode: typeof VSCode, guard: () => string, stop: () => void) => {
  const workspace = guard();
  const config = vscode.workspace.getConfiguration("openaiNextEdit");
  if (
    vscode.workspace.getConfiguration("nextEditEditorFixture").inspect("disposableProfile")
      ?.globalValue !== true ||
    config.get("enabled", true) !== true ||
    config.get("anticipation", false) !== false
  )
    throw Error("Calibration profile prerequisites missing");
  const key = config.inspect("apiKey")?.globalValue;
  if (typeof key === "string" && key.trim()) throw Error("Calibration requires blank user API key");
  const checkoutValue = vscode.workspace
    .getConfiguration("nextEditInstalledMatrix")
    .inspect("benchmarkCheckout")?.globalValue;
  if (typeof checkoutValue !== "string" || !path.isAbsolute(checkoutValue))
    throw Error("Calibration checkout user setting required");
  const root = fs.realpathSync(checkoutValue);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  if (manifest.name !== "openai-next-edit" || manifest.publisher !== "costleya")
    throw Error("Invalid calibration checkout");
  const expected = path.join(root, "benchmarks", "editor-calibration.cjs");
  if (!fs.existsSync(expected)) throw Error("Calibration checkout must contain the #58 runner");
  const entry = fs.realpathSync(expected);
  if (entry !== expected) throw Error("Invalid calibration entry");
  stop();
  const runner = require(entry);
  if (typeof runner.runCalibration !== "function") throw Error("Calibration export unavailable");
  const previousMode = process.env.NEXT_EDIT_BENCHMARK_MODE;
  let receipt;
  try {
    process.env.NEXT_EDIT_BENCHMARK_MODE = "controlled";
    try {
      receipt = safeReport(await runner.runCalibration(vscode));
    } catch (error) {
      const categories = new Map([
        ["Unexpected activation fetch", "unexpected-activation-fetch"],
        ["Calibration fetch rejected", "unexpected-fetch"],
        ["Calibration cleanup failed", "cleanup-failed"],
        ["Installed session export unavailable", "session-unavailable"],
        ["Calibration publication failed", "publication-failed"],
        ["Calibration before snapshot mismatch", "before-snapshot-mismatch"],
        ["Calibration after snapshot mismatch", "after-snapshot-mismatch"],
      ]);
      receipt = {
        status: "failed",
        mode: "controlled",
        error: categories.get(error instanceof Error ? error.message : "") ?? "calibration-failed",
      };
    }
  } finally {
    if (previousMode === undefined) delete process.env.NEXT_EDIT_BENCHMARK_MODE;
    else process.env.NEXT_EDIT_BENCHMARK_MODE = previousMode;
  }
  if (guard() !== workspace) throw Error("Calibration workspace changed");
  fs.writeFileSync(
    path.join(workspace, "calibration-receipt.json"),
    JSON.stringify(receipt, null, 2),
  );
  if (receipt.status !== "completed") throw Error("Controlled calibration did not complete");
};
