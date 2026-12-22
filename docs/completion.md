# Completion

`requestCompletion` accepts a bounded outbound editor snapshot with a required top-level `languageId` supplied by the host as completion metadata and returns an insertion at the absolute UTF-16 cursor offset, or `undefined`. It requires a collapsed selection at a valid cursor boundary. The request includes the active language and up to 24,000 UTF-16 units before and 8,000 after the cursor. The provider receives the cancellation signal and a result arriving after cancellation is discarded.

Cursor completion uses the same related excerpts and file filters as next
edit. The context collector approves up to five related snapshots and caps
each at 8,000 UTF-16 units. An approved short file can be included in full.
This applies across languages. See [editor context](editor-context.md) for
the workspace and exclusion rules.

## Completing a text span

The extension fixes the span before sending the request. On a line with
content, it takes up to 32 UTF-16 code units on each side of the cursor
within that line. On a blank or indented empty line, it includes the
previous line and up to two following lines, capped at 96 UTF-16 code
units per side. This gives the model text to copy even when the cursor
sits between an opening line and the end of a block.

Both cases preserve indentation, punctuation and line endings. Boundaries
avoid splitting surrogate pairs and CRLF. Either side can be empty.
The four fields in the prompt reconstruct the active excerpt in order.

| Field    | Text from the request snapshot                 |
| -------- | ---------------------------------------------- |
| `prefix` | Context leading up to the span                 |
| `before` | Left part of the span, ending at the cursor    |
| `after`  | Right part of the span, starting at the cursor |
| `suffix` | Remaining context after the span               |

For example, with the cursor at `print(dead▏)`, the model receives
`before` equal to `print(dead` and `after` equal to `)`. A response of
`print(deadline)` contributes just `line`. A response of `eadline` fails
the exact boundary checks. There is no search for a matching word elsewhere
in the file.

On a blank line, a response can copy both anchors correctly yet repeat
the surrounding block inside the gap. The extension checks the proposed
lines against both neighbors before offering the insertion. For example,
if a suggestion repeats the opening line above the cursor and reuses the
closing line and statement below it in reverse order, the extension
discards the suggestion. The comparison ignores indentation and allows
spacing between the first word and opening punctuation directly after it
on the first line. The rest of that line must match exactly. It requires all
the remaining nonblank lines to match the following lines, including
the number of occurrences. A new body statement can still be offered.
An intentional repetition of the entire block can also be suppressed.
This check never rewrites the proposed text or deletes existing lines.

The response must contain the complete, unchanged left and right parts with
a nonempty insertion between them. Empty or whitespace-only insertions,
malformed framing, unsupported control characters, unpaired surrogates and
incompatible line endings are rejected. If IntelliSense supplied an allowed
prefix, it applies to the insertion alone. These checks establish where the
text belongs. They cannot establish whether the proposed code is useful.

## Typing while a request is pending

Each verified caret edit advances the live snapshot. To compute the remaining
insertion, the extension appends the proposed insertion to the original text
left of the cursor. The current left side must be a prefix of that result,
and the right side must still match exactly. The extension removes the current
left side once and offers the remainder at the current cursor.

For example, a request made after `d` can return `deadline`. If the user
typed `ead` while waiting, only `line` remains. A verified same-line
Backspace can make a previously typed character part of the remainder again.
Typing the whole completion consumes it. Divergent typing causes a fresh
request when eligible. The [foreground lifecycle](lifecycle.md) separately
checks editor identity, versions, eligibility and cancellation.

## Request details

The host supplies the original snapshot's UTF-16 `documentLength` locally.
It lets the extension distinguish the final line of a file without a trailing
newline from a clipped excerpt. The model never receives this field. A
partial line can anchor the response, but cannot prove a full-line repetition.

Hosts should supply the optional `eol` value (`"\n"` or `"\r\n"`) from the editor, especially when the bounded snapshot has no line ending. Without it, line endings are inferred from the snapshot, defaulting to LF. The prompt and response validation use the selected convention.

For sufficiently large prefixes, the prompt separates an interior stable prefix on an absolute 4,096 UTF-16 unit grid from the live surrounding context. The outer `prefix` then consists of `prefixBeforeStable`, `stablePrefix` and `prefixAfterStable` in that order. The cursor span and related excerpts stay in the live portion. Smaller contexts retain the single JSON prompt. Boundaries move inward when needed to preserve surrogate pairs and CRLF. This partition enables provider caching but does not guarantee a cache hit.

`requestCompletionResult` distinguishes an insertion (`edit`), an explicit model abstention (`no_edit`), a suppressed request or cancellation, invalid completed output, and a provider failure with its status. The model is instructed to return exactly `<|no_completion|>` when no useful insertion is needed. Marker-prefixed malformed responses are invalid. The `requestCompletion` convenience wrapper returns only edits and otherwise returns `undefined`.

Typed provider failures produce `provider_failure`. Unexpected rejections from an injected provider propagate as before and are never treated as `no_edit`.
