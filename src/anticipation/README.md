# Anticipatory next edits

The coordinator holds one short-lived candidate for a nearby cursor position
in the current document. The editor adapter can call `speculate()` after a
settled edit or successful acceptance when the foreground pipeline is idle.
The coordinator predicts the next line with a collapsed selection. Treat that
heuristic as a starting point for evaluation.

## Editor integration

Activation wiring is the editor adapter's responsibility. Use the foreground
coordinator's `publish` method to apply its normal snapshot and edit checks
before presenting a cache hit.

- Use `ANTICIPATION_CONFIGURATION` as the manifest contribution for
  `openaiNextEdit.anticipation`. It defaults to false and discloses additional
  API requests. Add this contribution when wiring the manifest. The adapter
  must explicitly read the opt-in setting before scheduling work.
- Use the same context, history, routing and request preparation as foreground
  inference. The opaque comparison key must cover the complete effective
  request, including provider/model, prompt, history, surrounding files and
  generation options. Keep keys in memory. Use the same outbound exclusion
  policy for speculation and foreground work.
- Include live automatic eligibility in the host policy. For automatic
  presentation, call `acceptance.allowsAutomatic(edit, actual)` on the
  returned edit, whose range can differ from the predicted cursor. End the
  automatic attempt if the guard rejects that edit.
- Mark the foreground pipeline busy from the start of its trigger, and call
  `foregroundStarted()` before asynchronous preparation. Once the foreground
  pipeline has built the exact request key, call `take(actual, key)` before
  inference. After the acceptance guard passes, publish the matching edit
  directly with `foreground.publish(actual, edit)`. A `true` result satisfies
  the request without foreground inference. Treat `false` as unpublished and
  revalidate the current request before doing any further work. A cache miss
  continues with normal foreground inference if the request is still current.
  Release the busy flag after the foreground pipeline settles.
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
dependent edits as well as request counts and wait times. Track successful
publication separately from lookup hits, since the acceptance guard or
lifecycle can reject a hit. Prediction usefulness and editor-visible latency
need separate evidence from live runs.

## Controlled evidence audit, 2026-11-05

Audited integration base `18937419bd23af10ff585148b9cd04ac62555260`.
The existing finite tests below passed on Node.js 24.21.0 and Vitest 5.0.5.
Their requests return fixed in-process responses. Counts describe injected
request callbacks, which can bypass provider transport and billing.

| Existing fixture                                                                              | Denominator and result                                                                                                                                                                                                                                                                                                                   | Request and wait observations                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.test.ts`, “predicts one next-line target and consumes an exact live match once”        | Two explicit lookups of one prepared candidate. One hit and one miss, each 50%. The miss is a second lookup after consumption.                                                                                                                                                                                                           | One speculative callback and `extraRequests = 1`. `remainingWaitMs = 12` is a supplied test value, with invalid values ignored. It is arithmetic coverage, without a measured elapsed wait.                                                                                       |
| `extension.test.ts`, “correlates only a genuine speculative … with its producer scope”        | The two selected post-acceptance automatic lookups give one unchanged-context hit and one changed-context miss, each 50%. Each scenario also starts with a manual lookup before any candidate exists. Including those two initial misses gives four lookups, one hit (25%) and three misses (75%), derived from the session lookup path. | The hit uses two callbacks, one initial foreground and one speculative. The miss uses three, adding one foreground fallback. Total across the pair is five callbacks, including two speculative callbacks. Neither scenario accepts the predicted edit or asserts a numeric wait. |
| `extension.test.ts`, “reuses a completed speculative edit when the cursor reaches its target” | One predicted target is reached and its cached edit is accepted. The final document is asserted as `a!\nlater`, following the initial accepted insertion into `a\nnext`.                                                                                                                                                                 | Two callbacks total supply the initial insertion and speculative replacement. Reaching and accepting the target adds no inference callback. Two acceptance events are asserted. Numeric remaining wait is unobserved.                                                             |

The last fixture proves an accepted predicted outcome for one scripted input
and fixed response. It adds evidence beyond a lifecycle lookup hit. These
separate fixtures do not constitute one combined workload or a representative
prediction success rate.

All 49 existing anticipation tests passed, including rejection of changed
document, editor, version, target and request context, a hit made stale before
publication, and an overlapping rewrite at the accepted document revision.
The gating fixture exercises disabled anticipation and observes zero
preparation calls, which prevents reaching its speculative request callback.
The selected session tests also passed configuration-change cancellation and
post-acceptance suppression through both foreground and selection lookup.

The existing session default-off test passes, but its zero-fetch assertion
uses an injected request callback. It does not independently count speculative
callback invocations. This limits the session-level zero-call evidence.

The audit reran only these existing tests, without a live provider or editor.
The commands below were run at the historical integration base named above.

```sh
node_modules/.bin/vp test run src/anticipation/index.test.ts src/anticipation/publication.test.ts
node_modules/.bin/vp test run src/extension.test.ts -t 'does not speculate by default after accepting an edit|reuses a completed speculative edit when the cursor reaches its target|aborts pending speculation when configuration changes and discards the late result|correlates only a genuine speculative|does not link blocked speculation to fresh work'
```

The second command passed seven selected cases and skipped 217 unrelated
cases. Test-runner duration is wall time for the test process. It does not
measure service latency, remaining suggestion wait or editor paint. The
session records `performance.now()` elapsed around foreground coordinator
work, but these selected fixtures do not assert or export that numeric value.
The 12 ms unit value is neither modeled service time nor measured wall time.

At the audited base, remaining observations were session-level default-off callback counts,
measured remaining wait for the accepted prediction, and reconciled lookup
denominators and actual provider dispatch counts for the same workload.
Provider quality, latency and cost benefits remain unestablished. The installed
A01 candidate became stale before acceptance and supplies no positive accepted
prediction evidence.

## Accepted-prediction wait measurement

At historical revision `4828fc5c783732276aad4f0853ae8550e0a49a1c`, the
accepted-prediction session fixture emits
`completed-speculation-remaining-wait` JSON. Its monotonic
`node:perf_hooks` clock starts immediately before assigning the predicted
target selection and firing the real session selection listener. It stops
inside the observer for the resulting automatic `provider-handoff` diagnostic.
The fixture requires a `reused` diagnostic with the same request ID, accepts
the item, and asserts final text `a!\nlater` and two acceptance events.
The elapsed measurement covers target arrival, lookup, validation and handoff.

The fixture returns fixed responses from two injected request callbacks, one
initial foreground response and one speculative response. The accepted cached
edit requires no additional inference callback. Its reported lookup denominator
contains only automatic `reused` or `cache-miss` diagnostic outcomes. Manual
lookups and speculative producer events are excluded from that denominator.

Run the historical fixture from a checkout of that revision:

```sh
node_modules/.bin/vp test run src/extension.test.ts -t 'reuses a completed speculative edit when the cursor reaches its target'
```

The focused verification run on 2026-11-05 measured **2.038542 ms** for one
sample on Node.js 24.21.0 and Vitest 5.0.5. It emitted one automatic lookup,
one hit and zero misses, giving 100% hits and 0% misses over that single
automatic lookup. The same run reported two request callbacks, including one
extra speculative callback, two accepted edits, and final text `a!\nlater`.
The sample is measured elapsed time with the boundary above. The separately
supplied 12 ms counter-test value remains arithmetic evidence.

This interval ends at session handoff. It excludes editor paint, a live service
request, and the later acceptance command. Each invocation emits its own
measurement without a deadline assertion. It supplies a controlled accepted
prediction wait observation, with no comparison against foreground-only wait.

## Existing installed transport receipt

The receipt committed at `4758520628d747f0c948ddbc93fe862f6154233d` in
`docs/evidence/issue-20/installed-matrix-followup/results.json` provides a
separate controlled provider-pipeline observation. In fixture session 5,
`followup-A01-off-accepted` contains one foreground `transportRequest` and
zero speculative dispatches. `followup-A01-single-right-hit` adds one
foreground and one speculative dispatch. `followup-A01-hit-accept-attempt`
adds none. The three checkpoints total two foreground and one speculative
dispatch to the in-process transport. The fixture enforces anticipation off
at startup, while the sanitized receipt omits per-checkpoint setting snapshots.

The on checkpoint records two `cache-miss` outcomes and one `reused` outcome,
giving 33.3% hits and 66.7% misses over its three recorded lookups. Automatic
scope 5 was created after lookup at `391537.201625` ms, then handed off at
`391538.086625` ms. Their 0.885 ms difference covers that later boundary.
It cannot supply the full target-arrival interval measured by the session
fixture above. All of these timestamps use the extension-host performance
clock. The installed candidate became stale before acceptance and left `old`
unchanged. The session fixture supplies the separate accepted-outcome proof.
