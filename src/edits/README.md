# Dependent next edits

`generateNextEdit` takes the captured editor snapshot and version, the permitted
context collected from that snapshot, chronological history, and the existing
provider's `request` method. Only the active window can be edited. The
provider receives a partitioned prompt with active and related snapshots
in the stable prefix, and the task, cursor, selection, diagnostics, and
history in the live suffix. Each request builds both parts from its current
capture. The transport owns cache breakpoint serialization and service
eligibility.

History is chronological and includes visible removed and inserted text,
the event kind, and absolute UTF-16 change offsets in each record's after
snapshot. The generator walks the active document's history backward from
the exact captured text and projects the visible window through that chain.
Deletions at ambiguous window edges contribute no outbound change text.

Both next-edit routes request strict JSON Schema output. A foreground response
contains an `edits` array with up to three ordered edits. An empty array means
abstention. A speculative response contains one `edit`, with `null` for
abstention. The extension validates each proposed change against the document. An edit uses
`kind: "edit"`, an exact `anchor` from the active window, its
zero-based `occurrence`, and a `replacement`. Occurrences count literal
matches from left to right, including overlapping matches. An empty
replacement deletes the anchor. To insert at an edge, retain the anchor and
add text on the appropriate side. An empty document permits an empty anchor
at occurrence zero.

Each sequence anchor and occurrence refers to the active window after all
preceding sequence edits have been applied. Validation also projects those
edits into the document and mutation history before checking the next one.
The initial capture bounds the editable window; subsequent edits can only
target that window as it evolves.

The sequence generator can publish a validated complete object as a
provisional callback before the response finishes. Its terminal result is
authoritative: malformed or inconsistent final JSON, an invalid later edit,
or a provider failure invalidates the remaining provisional sequence. A
buffered transport emits edits after receiving the complete response. Foreground
generation uses the sequence API; speculative generation continues to use the
buffered single-edit API and is suppressed while a sequence owns follow-up. The host
must discard queued steps when the user dismisses a suggestion, types a
divergent change, or the expected document state becomes stale.

Anchors match the captured document's literal line endings. Replacement LF
is normalized to CRLF in CRLF documents. The generator rejects lone CR,
mixed document line endings, malformed UTF-16, and edit boundaries that
split a surrogate pair or CRLF. A document without line endings uses LF.

The resulting edit has absolute UTF-16 `start` and `end` offsets, the exact
`expectedText` at that range, the replacement `text`, and the snapshot's
`uri` and `version`. Preview and apply that replacement as a single operation.

The VS Code host can set `postApplyCursor` when its native Add Missing Imports
action produces the same document text as the proposed edit. The host uses the
action only for comparison and calculates the typing position in the resulting
text after normalizing line endings. Suggestions without an exact native match
use the normal preview cursor.

Before publishing the preview and again at acceptance, the extension host
must check the active URI and version, check the expected text at the range,
and use the editor's version-aware application mechanism. The host owns
cancellation, routing, document permissions, and rechecking exclusions.
It supplies the same editor capture to context collection and generation.

The result discriminant separates a usable `edit`, model `no_edit`,
client `suppressed` output, `invalid` input or model JSON, and
`provider_failure` with the transport status. These distinctions let routing
and telemetry use the actual outcome. Suppression covers identical and
whitespace-only replacements, identifiable spacing changes on simple
JavaScript or TypeScript lines, and direct reversals of applicable history.
It also rejects deletion-only model edits that remove an identifier character
or multiple non-whitespace characters, even when an anchor retains surrounding
text, unless verified history supports the same identifier shortening. These carry the
`destructive` reason so the host can try an independent suggestion. A rejected
sequence step stops validation because later anchors depend on that step.
Ambiguous formatting decisions are left to the model instructions.

## Live evaluation scenarios for #19

Capture the user changes in the order listed, then request a suggestion with
the indicated cursor and context. Compare the entire document after applying
one suggestion. For an abstention case, expect the document to stay identical
and record the outcome category separately.

| Scenario                    | Captured state                                                                                                                                                                                                                                        | Expected result                                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Distant rename              | Rename declaration `function retryDelay(ms) { return ms * 2 }` to `function backoffDelay(ms) { return ms * 2 }`. Edit an unrelated comment, then leave the cursor near the declaration with `const wait = retryDelay(10)` farther down in the window. | Update the call to `const wait = backoffDelay(10)`. Preserve the declaration and comment.                              |
| Repeated text               | Include two identical `return format(value)` lines. Rename the parameter `value` to `amount` in only the second function.                                                                                                                             | Update only the second return line. Preserve the first function.                                                       |
| Dependent expression        | Change `const min = 0` to `const min = 1` beside `const max = 10`. Leave a distant `const bounded = Math.min(max, Math.max(0, input));`.                                                                                                              | Replace the inner clamp bound with `min`. Preserve the surrounding expression and semicolon.                           |
| Multiline signature         | Change `function load(id, timeout)` to `function load(id, options)` and update its body to read `options.timeout`. Leave a distant call with arguments `id,` and `500,` on separate lines.                                                            | Replace the second argument with `{ timeout: 500 }` in one operation. Preserve the call delimiters and trailing comma. |
| Evidence outside the window | Use the distant rename setup, but leave the declaration change outside the permitted window and show the old call with no supporting evidence.                                                                                                        | Abstain.                                                                                                               |
| Target outside the window   | Show the renamed declaration but put the dependent call outside the permitted window.                                                                                                                                                                 | Abstain when the visible code needs no edit.                                                                           |
| Already propagated          | Use the distant rename setup with every visible call already updated.                                                                                                                                                                                 | Abstain.                                                                                                               |
| Unrelated history           | Edit a comment in otherwise correct code.                                                                                                                                                                                                             | Abstain.                                                                                                               |
| Freshly accepted            | Capture the change to the final remaining call as an assistant acceptance.                                                                                                                                                                            | Abstain.                                                                                                               |
| Correct without history     | Request at a complete expression in a correct document with no history.                                                                                                                                                                               | Abstain.                                                                                                               |
