# Completion

`requestCompletion` accepts a bounded outbound editor snapshot with a required top-level `languageId` supplied by the host as completion metadata and returns an insertion at the absolute UTF-16 cursor offset, or `undefined`. It requires a collapsed selection at a valid cursor boundary. The request includes the active language and up to 24,000 UTF-16 units before and 8,000 after the cursor. The provider receives the cancellation signal and a result arriving after cancellation is discarded.

Cursor completion uses the same related excerpts and file filters as next
edit. The context collector approves up to five related snapshots and caps
each at 8,000 UTF-16 units. An approved short file can be included in full.
This applies across languages. See [editor context](editor-context.md) for
the workspace and exclusion rules.

Only completed text responses are considered. Structured refusals and other provider failures produce no suggestion. Empty or whitespace-only responses, fences, control characters, invalid surrogate pairs, obvious context echoes, and incompatible line endings are rejected. If a reply repeats an exact member-call prefix at the cursor, the extension can validate and insert the remaining text. The checks can reject legitimate text and do not establish syntactic correctness.

A pending completion can survive matching typing and a verified same-line deletion immediately before the caret. The extension compares the proposed source with the latest editor text and offers only the missing insertion at the current caret. If the prefix diverges or the text after the caret changes, it requests a fresh completion when eligible.

Hosts should supply the optional `eol` value (`"\n"` or `"\r\n"`) from the editor, especially when the bounded snapshot has no line ending. Without it, line endings are inferred from the snapshot, defaulting to LF. The prompt and response validation use the selected convention.

For sufficiently large prefixes, the prompt separates an interior stable prefix on an absolute 4,096 UTF-16 unit grid from the live surrounding context. Related excerpts go in the live portion. The model is instructed to reconstruct the prefix in order. Smaller contexts retain the single JSON prompt. Boundaries move inward when needed to preserve surrogate pairs and CRLF. This partition enables provider caching but does not guarantee a cache hit.

`requestCompletionResult` distinguishes an insertion (`edit`), an explicit model abstention (`no_edit`), a suppressed request or cancellation, invalid completed output, and a provider failure with its status. The model is instructed to return exactly `<|no_completion|>` when no useful insertion is needed. Marker-prefixed malformed responses are invalid. The `requestCompletion` convenience wrapper returns only edits and otherwise returns `undefined`.

Typed provider failures produce `provider_failure`. Unexpected rejections from an injected provider propagate as before and are never treated as `no_edit`.
