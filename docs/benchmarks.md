# Correctness and latency benchmarks

Evaluate deterministic editor safety, live suggestion usefulness, and responsiveness separately. A controlled response can verify the harness or the editor's application behavior. Only real integrated runs can establish product quality and timing.

## Calibration reference

Narrow synthetic client measurements put the warm median for complete responses at about 0.8–1.0 seconds on simple workloads. Ten measured requests per fixture produced medians of 779 ms for continuation, 887 ms for a history-driven rename, and 922 ms for a structured expression edit. Selected continuation context controls later measured 804–868 ms. A single cold continuation warmup took 2,311 ms. These measurements include client/network completion and exclude editor display. The sample sizes are too small to set a p95 release limit. Fresh generation in those experiments did not meet the aspirational 200–300 ms goal.

In an isolated experiment, matching typing made the remainder available in under 0.5 ms at the median. That measurement ends at local availability. It provides no visible-update, acceptance, or dismissal timing.

With 24k characters before and 8k after the cursor, a distant history-dependent probe succeeded in 1/10 attempts, a nearby rename in 9/10, and a no-edit probe in 1/10. Treat these as workload-specific observations. In particular, use independent quality floors for difficult edits and abstention.

## Measurement protocol

Attach a sanitized run manifest to each report. Record the tested commit and build, installed editor version, OS, hardware, model and service labels, context budget, scheduler settings, adapter revision, and workload split. Include the commands and exact action replay used for that run. Use a dedicated editor profile, synthetic workspaces, and fixed editor settings. Reset the document, selections, history, and open files before each attempt. Preserve the declared category mix even when a category performs poorly.

Start the foreground baseline with anticipation disabled. Run the anticipation experiment separately with the same mix. Use an explicit restart/reset procedure for cold trials and document what the procedure resets, including any service cache that cannot be reset. Warmup requests belong outside measured trials. Keep cold and warm, and short and multiline, latency distributions separate.

Record the triggering editor action, dispatch, complete response, handoff, and observed usable display on a common monotonic time base. Trigger-to-display includes scheduling and debounce. To measure display externally, capture the triggering action and the first frame with the complete, usable suggestion. Record capture rate, the frame-selection rule, clock alignment, and uncertainty from input delivery and frame quantization. Mark display unavailable when it cannot be observed. A decoration or editor API handoff remains a separate timing endpoint. Apply the same observation method to matching-typing updates, acceptance, and dismissal, using each action as the corresponding origin.

Count all attempted trials for quality. Report completed no-edit responses, invalid responses, refusals, truncations, service errors, timeouts, suppression, and unnecessary visible suggestions distinctly. Latency percentiles describe the observations available for each endpoint. Report the observation counts and missing observations alongside percentiles, so fast completions cannot conceal failed or unobserved trials. Record foreground, speculative, and retry inference requests, and input, output, and cache token usage. For matching-typing reuse, require zero additional inference requests solely to retain the remainder.

Run deterministic scenarios with controlled responses. Require the expected document outcome and zero unsafe or stale applications across the suite. Keep those results separate from live usefulness measurements. For useful edits, assess the resulting behavior and verify preservation of unrelated code.

## Release decisions

Run calibration before acceptance and retain its full category and timing breakdown. Use it to propose numerical category floors, cold and warm p50/p95 display limits, local visible-update limits, and per-workload request budgets. Record the owner's decision, the frozen sample sizes and mix, and the exact configuration before running the independent acceptance dataset. Failed limits stay visible in the report. Changing a limit or workload after calibration requires a recorded owner decision before a new acceptance run.

No release limits or installed-editor results have been established by the fixture checks. The integrated editor adapter and observed display measurements are required for the live runs. Publish sanitized reports and the commands needed to reproduce them. Keep source text, prompts, credentials, and raw service output out of shared evidence.

## Runner and adapter

Use Node 24. The runner imports a dataset and an adapter by path and writes a JSON report. Settings are optional JSON adapter configuration. Set `temperature` to `cold` or `warm` and `anticipation` to `off` or `on` to label the run. The adapter must configure the editor accordingly. The runner carries these labels even if the attempt times out. Supply credentials through the editor's settings or inherited environment and keep them out of the benchmark settings file.

Choose a fresh, unique output path for each run. The runner reserves it before loading the adapter and fails if the path already exists or cannot be created. A failed run may leave an empty or partial report at that path.
The runner rejects unknown or repeated options and requires settings to be a JSON object. If an adapter does not settle after abort, the CLI saves the partial report and exits with a failure status.

```sh
node benchmarks/runner.mjs \
  --dataset "$dataset_path" \
  --adapter "$adapter_path" \
  --settings "$settings_path" \
  --timeout-ms "$trial_deadline_ms" \
  --repetitions "$trial_repetitions" \
  --output "$report_path"
```

The adapter exports an async function taking the scenario and an options object with `signal`, `settings`, and `iteration`. It owns editor setup, action replay, instrumentation, and cleanup. On deadline, the runner aborts the signal and gives the adapter one second to finish cleanup and return partial observations. Resolve only once the editor is isolated. If the adapter does not settle, the runner retains the timeout and stops the suite. Supply explicit observations for failures and timeouts where available. Keep unavailable endpoints absent. The runner summarizes evidence and leaves acceptance unevaluated.

### Workloads and sample plan

Use `benchmarks/datasets/calibration.json` for calibration and
`benchmarks/datasets/acceptance.json` for the held-out run. Each has two distinct scenarios per category, with two additional
outside-context abstention controls in the acceptance set. Keep the acceptance cases out of tuning. The live
scenarios provide synthetic snapshots, editing context, and human judging
rubrics. Record the adapter's setup and exact action replay before collecting
timings. Review the resulting behavior and the rubric's preservation checks
before assigning the outcome.

For initial calibration, plan 10 attempts per scenario per temperature
(80 cold and 80 warm trials). For acceptance, plan 25 attempts per scenario
per temperature (250 cold and 250 warm trials). Run that plan with anticipation
off and separately repeat it with anticipation on when evaluating anticipation.
Report the scenario counts and latency sample counts for each length stratum.
Review whether the observed sample sizes and uncertainty support the proposed
limits before freezing the acceptance plan. Repeated trials estimate variability
for these scenarios, and provide limited evidence about other workspaces.

Run deterministic editor checks separately using the cases in
`benchmarks/datasets/deterministic.json`. To verify runner plumbing locally
with fixture observations, use the controlled adapter and the focused Vitest suite.

```sh
vp test run benchmarks/runner.test.mjs
node benchmarks/runner.mjs \
  --dataset benchmarks/datasets/deterministic.json \
  --adapter benchmarks/controlled-adapter.mjs \
  --output "$report_path"
```

The report groups quality and latency by category and by the declared dimensions,
including their joint combinations. Timing values are in milliseconds. The
runner uses nearest-rank percentiles and Wilson 95% intervals for category
success rates. Use observed and expected counts to distinguish a measured zero
from a missing observation. The controlled adapter labels its reports
`controlled_fixture`.

For abstention success, a no-edit outcome with an explicitly visible suggestion
does not count as successful. Missing visibility remains unobserved.

The deterministic safety verdict needs explicit `unsafe`, `stale`, and
`documentCorrect` observations on every deterministic attempt. Reuse cases also
require `reuseSucceeded: true` for the expected remainder and an explicit `requests.reuse` count of zero. Keep these fixture verdicts
with the fixture evidence and run the cases through the installed editor for
product safety evidence.

## Compare suggestion configurations

Use the comparison command to run the same synthetic cases and repetitions
through foreground suggestion generation with two model IDs or two prompt
revisions. Run it from the repository root with Node 24. The default
transport supplies offline responses after the production provider has
serialized its request.

```sh
comparison_root="$(mktemp -d)"
node benchmarks/compare.mjs --mode model --a offline-model-a --b offline-model-b \
  --repetitions 2 --output "$comparison_root/models"
node benchmarks/compare.mjs --mode prompt --a baseline --b concise \
  --repetitions 2 --output "$comparison_root/prompts"
```

Each command writes `report.json` under a new private output directory.
In `cases`, each row pairs A and B for the same case and repetition. The
`diff` paths are relative to the output directory and show the actual
edit against that case's starting snapshot. Keep the directory local.
The report records each attempt's chosen route separately from its workload
category. The command alternates dispatch order across case/repetition pairs,
and each row records its order. `status` describes the suggestion outcome and
`quality` records a separate judgment where the fixture supports one.

In `aggregates`, each side has outcome counts and latency sample counts
alongside p50 and p95. Response latency runs from transport dispatch until
the provider returns its processed response or HTTP error. A missing timing
is recorded as `null`, including for transport rejection and timeout. If a
timed-out request fails to settle within the runner's cleanup window, the
command writes a partial report and exits with a failure status.

The comparison checks the model and instructions in the serialized request
before forwarding it to the transport. Each dispatched request records the
model and a SHA-256 fingerprint of the exact instructions. `baseline` uses
the production instructions. `concise` appends an instruction to prefer the
smallest useful change. The comparison report contains references to diff
files and excludes their contents, request bodies, and credential values.

The comparison reuses the eight #45 calibration scenarios. Its replay setup
restores the final typed space for `cal-continuation-02` and the unrelated
history document for `cal-abstain-02`. The #45 datasets also remain available
to the existing runner. Use each scenario's `judge` rubric when manually
reviewing edits the comparison leaves unjudged.
The second continuation case opens a related file. The production
continuation request serializes the active document's prefix and suffix.

Live inference requires `--live` and an inherited `OPENAI_API_KEY`. Load the
key through your usual local credential source before running the command.
Set `model_a` and `model_b` to two models available to that credential. The
prompt comparison uses the production default model, `gpt-6-luna`, on both sides.
The comparison uses the provider's HTTPS transport override. Its latency
measurements apply to that transport.

```sh
node benchmarks/compare.mjs --live --mode model --a "$model_a" --b "$model_b" \
  --repetitions 1 --output "$comparison_root/live-models"
node benchmarks/compare.mjs --live --mode prompt --a baseline --b concise \
  --repetitions 1 --output "$comparison_root/live-prompts"
```

Live runs send the synthetic case context and prompt to the configured model
service and may incur inference charges. Offline runs exercise request
construction, response handling, and report generation. The offline timings
reflect local fixture transport. The headless run has no editor display or
acceptance timing and establishes no release quality or performance threshold.
