# Anticipatory next edits

The coordinator holds one short-lived candidate for a nearby cursor position
in the current document. The editor adapter can call `speculate()` after a
settled edit or successful acceptance when the foreground pipeline is idle.
The coordinator predicts the next line with a collapsed selection. Treat that
heuristic as a starting point for evaluation.

## Editor integration

This module is not wired into activation. The current foreground coordinator
does not expose a `publish` method; an adapter must provide the lookup inside
its `ForegroundHost.request` callback and return a hit through that callback.
The foreground coordinator then performs its normal snapshot and edit checks
before presenting the result.

- Use `ANTICIPATION_CONFIGURATION` as the manifest contribution for
  `openaiNextEdit.anticipation`. It defaults to false and discloses additional
  API requests. Add this contribution when wiring the manifest. The adapter
  must explicitly read the opt-in setting before scheduling work.
- Use the same context, history, routing and request preparation as foreground
  inference. The opaque comparison key must cover the complete effective
  request, including provider/model, prompt, history, surrounding files and
  generation options. Keep keys in memory. Use the same outbound exclusion
  policy for speculation and foreground work.
- Include live automatic eligibility and the acceptance controller's
  `allowsAutomatic` guard in the host policy. Apply the guard to the actual
  returned edit before presenting it, because the edit range can differ from
  the predicted cursor. Keep the normal foreground validation, presentation
  and acceptance checks on the reuse route.
- Mark the foreground pipeline busy from the start of its trigger, and call
  `foregroundStarted()` before asynchronous preparation. Once the foreground
  pipeline has built the exact request key, call `take(actual, key)` before
  inference. A matching result can satisfy that request. A miss continues
  with normal foreground inference. Release the busy flag after the
  foreground pipeline settles.
- Call `update()` on settled cursor and selection movement. Call
  `invalidate()` on document changes, unrelated context changes, focus loss,
  dismissal, editor switches and any changes to enablement, snooze, exclusion
  or credentials. Call `dispose()` on deactivation. Always pass the abort
  signal through preparation and provider dispatch.

## Evaluation

Count hits and misses at foreground lookup, and report hit and miss rates over
their sum during opt-in runs. Count additional requests at speculative provider
dispatch, even if they are later canceled. Measure remaining foreground wait
from the original foreground trigger until its result settles and pass the
elapsed milliseconds to `recordForegroundWait()`. The installed adapter must
collect those timings.

Use a representative set of edit sequences to compare opt-in runs against
foreground-only runs. Record whether users actually accepted relevant
dependent edits as well as request counts and wait times. An exact reuse hit
shows that inference was avoided at lookup time. Prediction usefulness and
editor-visible latency need separate evidence from live runs.
