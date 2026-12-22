# Correctness and latency benchmarks

Evaluate deterministic editor safety, live suggestion usefulness, and responsiveness separately. A controlled response can verify the harness or the editor's application behavior. Only real integrated runs can establish product quality and timing.

## Calibration reference

Narrow synthetic client measurements put the warm median for complete responses at about 0.8–1.0 seconds on simple workloads. Ten measured requests per fixture produced medians of 779 ms for continuation, 887 ms for a history-driven rename, and 922 ms for a structured expression edit. Selected continuation context controls later measured 804–868 ms. A single cold continuation warmup took 2,311 ms. These measurements include client/network completion and exclude editor display. The sample sizes are too small to set a p95 release limit. Fresh generation in those experiments did not meet the aspirational 200–300 ms goal.

In an isolated experiment, matching typing made the remainder available in under 0.5 ms at the median. That measurement ends at local availability. It provides no visible-update, acceptance, or dismissal timing.

With 24k characters before and 8k after the cursor, a distant history-dependent probe succeeded in 1/10 attempts, a nearby rename in 9/10, and a no-edit probe in 1/10. Treat these as workload-specific observations. In particular, use independent quality floors for difficult edits and abstention.

## Measurement protocol

Attach a sanitized run manifest to each report. Record the tested commit and build, installed editor version, OS, hardware, model and service labels, context budget, scheduler settings, adapter revision, and workload split. Include the commands and exact action replay used for that run. Use a dedicated editor profile, synthetic workspaces, and fixed editor settings. Reset the document, selections, history, and open files before each attempt. Preserve the declared category mix even when a category performs poorly.

Measure a foreground-only baseline with a controlled replay adapter, then repeat the same workload with normal anticipation. Use an explicit restart/reset procedure for cold trials and document what the procedure resets, including any service cache that cannot be reset. Warmup requests belong outside measured trials. Keep cold and warm, and short and multiline, latency distributions separate.

Record the triggering editor action, dispatch, complete response, handoff, and observed usable display on a common monotonic time base. Trigger-to-display includes scheduling and debounce. To measure display externally, capture the triggering action and the first frame with the complete, usable suggestion. Record capture rate, the frame-selection rule, clock alignment, and uncertainty from input delivery and frame quantization. Mark display unavailable when it cannot be observed. A decoration or editor API handoff remains a separate timing endpoint. Apply the same observation method to matching-typing updates, acceptance, and dismissal, using each action as the corresponding origin.

Count all attempted trials for quality. Report completed no-edit responses, invalid responses, refusals, truncations, service errors, timeouts, suppression, and unnecessary visible suggestions distinctly. Latency percentiles describe the observations available for each endpoint. Report the observation counts and missing observations alongside percentiles, so fast completions cannot conceal failed or unobserved trials. Record foreground, speculative, and retry inference requests, and input, output, and cache token usage. For matching-typing reuse, require zero additional inference requests solely to retain the remainder.

Run deterministic scenarios with controlled responses. Require the expected document outcome and zero unsafe or stale applications across the suite. Keep those results separate from live usefulness measurements. For useful edits, assess the resulting behavior and verify preservation of unrelated code.

## Release decisions

Run calibration before acceptance and retain its full category and timing breakdown. Use it to propose numerical category floors, cold and warm p50/p95 display limits, local visible-update limits, and per-workload request budgets. Record the owner's decision, the frozen sample sizes and mix, and the exact configuration before running the independent acceptance dataset. Failed limits stay visible in the report. Changing a limit or workload after calibration requires a recorded owner decision before a new acceptance run.

No release limits or installed-editor results have been established by the fixture checks. The integrated editor adapter and observed display measurements are required for the live runs. Publish sanitized reports and the commands needed to reproduce them. Keep source text, prompts, credentials, and raw service output out of shared evidence.

## Runner and adapter

Use Node 26. The runner imports a dataset and an adapter by path and writes a JSON report. Settings are optional JSON adapter configuration. Set `temperature` to `cold` or `warm` and `anticipation` to `off` or `on` to label the run. The adapter must implement the labeled behavior. The runner carries these labels even if the attempt times out. Supply credentials through the editor's settings or inherited environment and keep them out of the benchmark settings file.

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
per temperature (250 cold and 250 warm trials).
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
revisions. Run it from the repository root with Node 26. The default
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
continuation request serializes the [cursor span](completion.md), surrounding
context and approved related excerpts. Historical measurements below used
the prompts in effect at the time of each experiment.

Live inference requires `--live` and an inherited `OPENAI_API_KEY`. Load the
key through your usual local credential source before running the command.
Set `model_a` and `model_b` to two models available to that credential. The
prompt comparison pins `gpt-6-luna` on both sides for both routes.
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

## IntelliSense shortlist replay (issue 67)

Run the paired experiment from the repository root with Node 24.
Omit `--live` to exercise the same pipeline with canned model responses.
Live mode uses the inherited `OPENAI_API_KEY` and sends the synthetic fixture
code to OpenAI. Redirect stdout to keep the JSON report.

```sh
node benchmarks/intellisense-shortlist/replay.mts --live --repetitions 3 > /tmp/intellisense-replay.json
```

The cases live in per-language JSON files under
`benchmarks/intellisense-shortlist/fixtures/`. Each case supplies the text
before and after the cursor, the IntelliSense source, and the expected edit.
Each pair uses the same cursor snapshot, active-file context and production
FIM model. The replay alternates which variant runs first. It checks that the
FIM request is identical whenever the shortlist is empty. The report records
the inserted text, syntax check, fixture-specific usefulness grade, separate
Decisions and FIM outcomes, input tokens, and elapsed time to a usable edit.
JavaScript and TypeScript edits are parsed. Python edits are graded against
the fixture's expected line and report `syntaxSafe: null`.
For TypeScript and JavaScript language-service fixtures, it measures local
collection once per snapshot and adds that cost to the guided attempt.
Recorded or missing candidate lists have no measured provider collection time.
The measurements end when a validated insertion returns, before editor display.

### What the extension sends

When `openaiNextEdit.intelliSenseShortlist` is enabled, eligible foreground
FIM requests query VS Code for completions at the cursor. This includes
automatic member access that the extension routes as a continuation. The
extension requests resolution of the first 24 items and uses plain, single-line
insertions of at most 128 UTF-16 code units. It removes duplicates, deprecated
items, snippets and candidates with additional edits. Most command-bearing
items are excluded. VS Code's TypeScript provider attaches a command even to
ordinary members such as `log`. For local dot access the extension can use the
plain identifier and explicit range of such a member without running the
command. A replacement must preserve
the text already typed and end at the cursor. For `console.lo`, the candidate
is `log` and the remaining insertion prefix is `g`.

One HTTPS request to `/v1/decisions` sends `gpt-6-luna` the language, up to
2,048 UTF-16 code units before the cursor, 1,024 after it, and all eligible
candidate texts. One choice question compares the candidates with a “none”
option. Each candidate includes the local line as it would look after insertion.
The client maps the returned `choice` ID to a single insertion prefix when
the answer's `confidence` is at least 0.40. It ignores the per-option
probabilities. A “none” choice, lower confidence or a failed request
leaves FIM unrestricted. The client checks the returned insertion.
For an identifier prefix, the next character
must also form a token boundary. With no qualifying result, FIM receives
its ordinary prompt. Collection has a 250 ms deadline and Decisions has a
separate 500 ms deadline. Cancellation or a changed editor snapshot discards
the request.

### Choice confidence sweep, December 12, 2026

A standalone Node experiment ran three live trials on each of 37 synthetic
snapshots using language-service or recorded candidates. Each trial used
one Decisions result. When a candidate won, the replay ran both guided and
unrestricted FIM in alternating order. Each cutoff then selected the matching
edit. Abstentions, timeouts and empty lists always used unrestricted FIM.

| Minimum confidence | Guided trials | Useful edits out of 111 |
| -----------------: | ------------: | ----------------------: |
|               0.30 |            96 |                      50 |
|               0.40 |            88 |                      51 |
|               0.50 |            76 |                      45 |
|               0.60 |            64 |                      42 |
|               0.70 |            55 |                      42 |
|               0.80 |            40 |                      36 |
|       Unrestricted |             0 |                      32 |

At hundredth increments, 0.37 through 0.45 tied for first. The 29 task-specific
snapshots tied at 38/87 for 0.30 and 0.40. The one extra success came from
the eight ambiguity probes, which accepted any supplied member on the
expected line. No selected candidate scored below 0.30.

Eight additional trials on each of the three snapshots affected by raising
the cutoff to 0.40 yielded 7/24 useful edits versus 1/24 at 0.30. These
repetitions measure the same three examples. Grading was sensitive to
formatting. Allowing trailing newlines in otherwise matching, syntax-safe
insertions tied the two cutoffs at 71/111 and gave 0.40 and 0.30 respectively
7/24 and 8/24 on the follow-up.

### Single-choice comparison, December 12, 2026

In 32 paired attempts with eligible candidates, the independent predicates
produced 19 useful edits and the single choice produced 21. Each admitted
25 intended prefixes. Predicates also admitted 23 extra prefixes and choice
admitted zero. There were four predicate timeouts and three choice timeouts.
Median paired ranking time fell by 44 ms. In the 17 pairs where both edits
were useful, median paired time through validation fell by 13 ms.

This run used a single-winner probability cutoff of 0.80. Every completed choice with
an intended candidate gave it at least 0.94. The irrelevant list had only
0.25 across all candidates. The current replay uses the separate confidence
field. The 16 additional pairs without eligible items
bypassed ranking and yielded 13 useful edits in each arm.

### Historical predicate replay, December 10, 2026

The following experiments used independent predicates with up to six
admitted prefixes. The current replay uses the single choice described above.

The recorded live run used Node 26.14.0, TypeScript 5.9.3 and Python 3.14.10.
An offline replay also passed on the project's Node 24.22.3 runtime.
Three counterbalanced repetitions of seven synthetic snapshots produced
**17/21 useful, syntax-safe edits with baseline FIM and 21/21 with the
shortlist**. In the ambiguous JavaScript label case, all three baseline edits
referenced out-of-scope variables. In the total case, the production syntax
check suppressed one baseline insertion. All six attempts on the motivating
`console.lo` case produced a useful call. Both variants had zero timeouts,
zero explicit no-edit outcomes and zero invalid-response outcomes.

| Snapshot                               | Useful baseline → guided | Collection (ms) | Median ms to useful edit, baseline → guided¹ | Added input tokens² |
| -------------------------------------- | ------------------------ | --------------: | -------------------------------------------: | ------------------: |
| TypeScript `console.lo`                | 3 → 3                    |            15.5 |                                    641 → 828 |                 329 |
| TypeScript tracking number             | 3 → 3                    |             1.2 |                                    483 → 594 |                 329 |
| JavaScript total, ten candidates       | 2 → 3                    |            12.7 |                                    480 → 605 |               2,251 |
| JavaScript label, three useful choices | 0 → 3                    |             1.9 |                                      — → 654 |               1,820 |
| Python irrelevant candidates           | 3 → 3                    |               — |                                    468 → 603 |                 677 |
| TypeScript empty list                  | 3 → 3                    |               — |                                    493 → 504 |                   0 |
| Python provider unavailable            | 3 → 3                    |               — |                                    439 → 454 |                   0 |

¹ Replay time includes ranking, FIM generation and the production syntax
validation step. Independent fixture grading follows the timer. Local
language-service collection is shown separately. Including collection and
normalization, the median paired change was −15 ms for `console.lo`, +119 ms
for the tracking number and +148 ms for the total, across pairs where both
variants returned a useful edit. The label case had no such pair.

² Per guided attempt, including Decisions input and the difference in FIM
input. Empty and unavailable cases had identical serialized FIM requests.

The initial 0.70 cutoff admitted an unsuitable numeric member
(`unreadCount`, 0.73) alongside the three useful label fields (0.89–1.00).
The final 0.80 cutoff retained those three and rejected all three irrelevant
Python candidates. This cutoff was calibrated on the fixtures. These results
informed the initial opt-in experiment. The gain was concentrated in two snapshots,
and ranking added latency and input tokens even when it selected nothing.
The headless run did not measure editor display, developer acceptance, or
the existing automatic structured-edit route.

A separate VS Code 1.150.0 desktop fixture queried the built-in TypeScript
provider for `fixtureLogger.lo`. It returned the ordinary method `log` in
19 ms on a warmed provider, and the production collector retained the exact
insertion prefix `g`.

### One-call FIM versus Decisions, December 10, 2026

This one-off experiment gave FIM the eligible candidate IDs, full text and insertion
prefixes in one Responses call. It asks for a candidate ID (or `null`) and
insertion together. The client checks a selected prefix against the normalized
insertion. An explicit `null` permits an unrestricted insertion. Empty and
unavailable lists use the same ordinary FIM request in both arms.

Six counterbalanced repetitions of the same seven snapshots used Node 24.22.3
and the same `gpt-6-luna` FIM model. In the 30 pairs with candidates, Decisions
produced **30/30** useful, syntax-safe edits and direct FIM produced **25/30**.
For the 25 pairs where both returned a useful edit, direct FIM was faster in
19 and saved a median **63 ms** within pairs. Across all 30 candidate pairs
the median saving to a terminal outcome, including suppressed edits, was 69 ms.

| Snapshot                               | Useful with Decisions | Useful with direct FIM | Median ms to useful edit, Decisions → direct |
| -------------------------------------- | --------------------: | ---------------------: | -------------------------------------------: |
| TypeScript `console.lo`                |                   6/6 |                    6/6 |                                    697 → 586 |
| TypeScript tracking number             |                   6/6 |                    6/6 |                                    633 → 595 |
| JavaScript total, ten candidates       |                   6/6 |                    6/6 |                                    644 → 578 |
| JavaScript label, three useful choices |                   6/6 |                    6/6 |                                    706 → 613 |
| Python irrelevant candidates           |                   6/6 |                    1/6 |                                    672 → 676 |
| TypeScript empty list (control)        |                   6/6 |                    6/6 |                                    484 → 491 |
| Python provider unavailable (control)  |                   5/6 |                    6/6 |                                    478 → 453 |

Times end after production syntax validation and include language-service
collection where measured (the first four rows). The remaining rows replay
supplied or unavailable lists. The direct Python irrelevant median represents
one useful result. Per-arm medians in the table and medians of paired
differences summarize different quantities.

All five direct failures with candidates occurred when the Python fixture
needed `get("billing_email", "")` and IntelliSense offered `items`, `keys`
and `values`. Direct FIM selected a candidate whose prefix did not match its
insertion, so validation suppressed it. Decisions rejected the irrelevant
list on every repetition. Two Decisions calls on `console.lo` timed out and
the ordinary FIM fallback still produced useful edits. One Decisions-arm
response on the unavailable-provider control was invalid despite identical
FIM requests in the two arms.

Across candidate cases, median FIM output was 25 tokens for the direct
structured response and 7 for Decisions-guided raw text. The measured
Decisions stage took 216 ms median, but removing it saved substantially less
time in the full request. The observed quality loss on irrelevant candidates
favors retaining the Decisions path.

### Shorter Decisions context

This one-off comparison changed only the nearby code sent to Decisions. The production
arm allows up to 2,048 UTF-16 code units before the cursor and 1,024 after it.
The 10-line arm keeps up to five preceding lines, the cursor line and four
following lines. The 20-line arm keeps up to ten preceding and nine following
lines. Both retain the production character ceilings. All arms send the same
candidate questions and use the same 0.80 threshold and 500 ms timeout.
FIM receives its usual source context and each arm's resulting shortlist.

The six synthetic snapshots include a locally obvious member, clues eight and
28 lines before the cursor, several useful choices, an irrelevant list, and
a 98-line class with substantial code on both sides of the cursor. Each
snapshot runs once in every ordering of the three arms. The report checks
the wire payloads and FIM context hashes and records individual scores,
shortlists, provider-reported tokens, and time through syntax validation.

**Live results, December 10, 2026.** Six repetitions of six snapshots yielded
36 matched groups and 108 FIM attempts on Node 24.22.3. Medians are in
milliseconds. Time to a useful edit includes ranking, generation and
validation, starting after candidate collection.

| Decisions context | Ranking | Paired ranking change | Time to useful edit | Paired change when both useful | Useful edits | Ranking timeouts |
| ----------------- | ------: | --------------------: | ------------------: | -----------------------------: | -----------: | ---------------: |
| Current           |     228 |                     — |                 674 |                              — |        35/36 |                0 |
| 10 lines          |     225 |                    −1 |                 671 |                   0 (33 pairs) |        34/36 |                1 |
| 20 lines          |     227 |                    +1 |                 681 |                 +17 (29 pairs) |        30/36 |                2 |

Over matched requests reporting usage on both sides, the two caps reduced
total Decisions input tokens by 11% and 9%, respectively. The largest class
sent 2,714 code units in production, 295 with 10 lines and 583 with 20. The
median paired ranking changes on that case were +6 ms and +12 ms.

In the ambiguous badge case, five completed 20-line rankings selected only
`unreadCount` and `id`. Neither was one of the three suitable display labels.
Four edits were suppressed and one returned `id`. The sixth ranking timed
out, allowing unrestricted FIM to return a useful label. All six
production-window attempts returned a useful label. All three windows also
produced six useful edits apiece on the irrelevant-candidate control.

Keep the production window for now. The smaller payloads saved tokens but
gave no consistent ranking or usable-edit speedup on these snapshots, and
the missing context sometimes prevented FIM from using a suitable prefix.

In the original predicate replay, guided FIM produced 21/21 useful edits
versus 17/21 for ordinary FIM. In the separate one-call comparison, Decisions handled irrelevant
candidates more reliably than direct selection. Users can disable ranking
with `openaiNextEdit.intelliSenseShortlist`.

### How many IntelliSense items should Decisions score?

On December 12, 2026, a live replay compared the first 3, 6, 10, and 24 raw
items in provider order. Each cap used production filtering, a 0.80 minimum
score, and up to six admitted prefixes. The 12 synthetic snapshots included
five wide lists where the cap changed which eligible candidates reached
Decisions. TypeScript and JavaScript provider captures came from VS Code
1.150.0. Four repetitions per snapshot balanced the order of the four caps.

| Raw cap | Useful edits, all 48 | Useful edits, 20 wide-list attempts | Median ranking time saved vs 24 | Median time saved when both edits useful | Mean Decisions input tokens saved per scored request |
| ------: | -------------------: | ----------------------------------: | ------------------------------: | ---------------------------------------: | ---------------------------------------------------: |
|       3 |                   28 |                                   3 |                           22 ms |                          7 ms (26 pairs) |                                                2,268 |
|       6 |                   30 |                                   5 |                           28 ms |                         12 ms (27 pairs) |                                                1,806 |
|      10 |                   27 |                                   3 |                           21 ms |                         14 ms (26 pairs) |                                                1,284 |
|      24 |                   32 |                                   6 |                       reference |                                reference |                                            reference |

Ranking times include timeouts and cover the 32 pairs that dispatched
Decisions in both arms. Token means cover the 30–31 pairs with ranking
usage reported on both sides. At $0.10 per million uncached input tokens,
these reductions save about $0.23, $0.18, and $0.13 per 1,000 scored requests,
respectively. Reported ranking output and cached input were both zero.
[Decisions pricing](https://developers.openai.com/api/docs/guides/decisions)

Useful-edit latency runs from ranking through FIM and validation, before
editor display. Separately, median warm native lookup across 15 captured
snapshots took 2.20, 2.34, 2.73, and 3.41 ms at the four caps. The wide cases
were chosen to exercise different ranks, so their frequency in ordinary
editing remains unknown.

Of the 14 useful cap-24 edits that used an admitted prefix, eight used the
first raw item, two used the sixth, and four used the nineteenth. The other
18 useful cap-24 edits came from unrestricted FIM.

Keep 24 as the raw input cap. The shipment tracking member ranked 19th and
produced 4/4 useful edits at 24 versus 1/4 at each smaller cap. The depot
region member ranked sixth and produced 2/4 useful edits at caps of six or
more versus 0/4 at three. Smaller lists sometimes helped too. The browser
close handler ranked third and yielded 2/4 useful edits at caps three and
six versus 0/4 at ten and 24. A qualifying member alone did not guarantee
a usable insertion.

### Developer intent versus general relevance

On December 12, 2026, a live replay alternated the two Decisions prompts
on the same 12 snapshots for four repetitions each. Both used the first
24 raw items, a 0.80 threshold and a maximum of six prefixes. The new
predicate asks whether the developer intends to type this exact candidate
and asks the model to reflect uncertainty when several completions fit.

| Outcome                                                 | Relevance | Intent |
| ------------------------------------------------------- | --------: | -----: |
| Useful edits when Decisions ran                         |     19/32 |  17/32 |
| Useful edits when Decisions was bypassed                |     14/16 |  14/16 |
| Decisions timeouts                                      |         1 |      2 |
| Intended prefixes admitted when both rankings completed |        26 |     26 |
| Other prefixes admitted when both rankings completed    |        24 |     24 |

Across the 30 pairs where both rankings completed, four pairs had only
irrelevant candidates. Both prompts admitted nothing in those four pairs.
The other 26 pairs each had one expected candidate. With the intent prompt
it scored 1.00 every time. The extra selections scored 0.93–0.99 and all
cleared 0.80. In particular, both prompts sent six prefixes for the browser
close handler and neither produced a useful edit in four attempts.

The median paired change was 3 ms slower for ranking across 32 pairs and
4 ms faster through validation in the 16 ranked pairs where both edits
were useful. This small sample showed no improvement in useful edits.
No ranked case had multiple rubric-valid answers, so the scores give
limited evidence for choosing a stricter threshold.
