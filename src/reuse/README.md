# Typed-prefix completion reuse

`reuseCompletion` advances a completed insertion to the snapshot after matching typing. Offsets are UTF-16 code units. The returned candidate carries the exact untyped text and a zero-width range at the new cursor. Applying it to the new snapshot produces the same document as accepting the original insertion, including any existing suffix. An explicit `postApplyCursor` stays at the same absolute offset in that final document. The coordinator validates that target before publishing the remainder.

## Editor handoff for issue #3

1. Store a candidate only after a completed plain insertion passes the lifecycle's current-snapshot check. Keep its immutable snapshot and edit together. Clear it when the preview is dismissed or an incompatible editor, cursor, selection, or eligibility transition occurs.
2. For a typing transaction, capture the editor's settled post-change snapshot and pass its document changes in pre-change coordinates. Correlate the document and selection notifications so the intermediate cursor state cannot trigger fresh work or prematurely discard the candidate. Clear the candidate for other transactions, including undo, redo, and edits whose origin cannot safely be classified.
3. Decide reuse before scheduling inference for the typing event. On `remainder`, call `coordinator.publish(candidate.snapshot, candidate.edit)` with the returned candidate. A successful publication replaces the old preview without invoking context, history, intent, or inference. Keep the returned candidate for the next typing event only if publication succeeds and the snapshot is still current. If publication returns false, discard the stale candidate and let normal trigger policy evaluate the current editor state. On `consumed`, clear the candidate, invalidate the old preview, and skip inference for that event. On `undefined`, invalidate the old preview, discard the candidate, and let normal trigger policy decide whether to request fresh work.
4. Keep the edit's insertion range canonical even when the editor uses a display range that includes a typed prefix. An IntelliSense adapter that must include the selected item's text in its display replacement should do so only when that text extends the current document slice and the proposed insertion extends the selected item's contribution. Validate the resulting replacement against the canonical edit before displaying it. Feed actual committed document changes into reuse, with replacement changes invalidating the candidate.

Keep the eligible candidate available to the typing handler across the paired document and selection notifications, even if the old preview is cleared during that transaction. The coordinator validates the snapshot when publishing and again when accepting. See [direct publication](../../docs/lifecycle.md#publishing-a-precomputed-edit).

For example, with `fet` before the cursor and the canonical remainder `ch("/api")`, a selected item that replaces `fet` with `fetch` can display `fetch("/api")` over the selected range. Both edits leave the same document, including any text after the cursor. Reuse itself always returns the canonical zero-width edit.

## Local timing

In a historical November 4 measurement on arm64 macOS with Node.js 24.21.0, a warmed in-process run of 3,000 calls per size produced these timings. Each call matched four UTF-16 code units of a multiline suggestion at the middle of a prebuilt document with an existing suffix and checked the returned remainder. These figures have not been remeasured for the current lifecycle interface.

| Document size (UTF-16 code units) |    Median |       p95 |
| --------------------------------: | --------: | --------: |
|                             8,192 |   2.83 µs |   3.04 µs |
|                           131,072 |  40.75 µs |  45.29 µs |
|                         1,048,576 | 330.29 µs | 367.08 µs |

These synthetic timings cover local validation and remainder construction. Snapshot capture, event handling, network inference, and editor paint are outside the measurement.
