# Completion

`requestCompletion` accepts a bounded outbound editor snapshot with a required top-level `languageId` supplied by the host as completion metadata and returns an insertion at the absolute UTF-16 cursor offset, or `undefined`. It requires a collapsed selection at a valid cursor boundary. The request includes the active language and up to 24,000 UTF-16 units before and 8,000 after the cursor. The provider receives the cancellation signal and a result arriving after cancellation is discarded.

Cursor completion uses the same related excerpts and file filters as next
edit. The context collector approves up to five related snapshots and caps
each at 8,000 UTF-16 units. An approved short file can be included in full.
This applies across languages. See [editor context](editor-context.md) for
the workspace and exclusion rules.

The request includes a zero-based cursor line and UTF-16 column relative to the transmitted excerpt. The response schema accepts `{"edit":null}` or an edit with `before` and `replacement` strings. The anchor must match the exact end of the sent prefix at the cursor. An empty anchor is allowed when the text before the cursor on its line is empty or contains only indentation. The replacement must start with the anchor. The extension removes the anchor and derives a cursor insertion from the remaining text.

Only completed responses are considered. Structured refusals and other provider failures produce no suggestion. The insertion passes through normalization and checks for whitespace-only output, fences, control characters, invalid surrogate pairs, obvious context echoes, and incompatible line endings. These checks can reject legitimate text and do not establish syntactic correctness.

Hosts should supply the optional `eol` value (`"\n"` or `"\r\n"`) from the editor, especially when the bounded snapshot has no line ending. Without it, line endings are inferred from the snapshot, defaulting to LF. The prompt and response validation use the selected convention.

For sufficiently large prefixes, the prompt separates an interior stable prefix on an absolute 4,096 UTF-16 unit grid from the live surrounding context. Related excerpts go in the live portion. The model is instructed to reconstruct the prefix in order. Smaller contexts retain the single JSON prompt. Boundaries move inward when needed to preserve surrogate pairs and CRLF. This partition enables provider caching but does not guarantee a cache hit.

`requestCompletionResult` distinguishes an insertion (`edit`), a null or unchanged edit (`no_edit`), a suppressed request or cancellation, invalid completed output, and a provider failure with its status. The `requestCompletion` convenience wrapper returns only edits and otherwise returns `undefined`.

Typed provider failures produce `provider_failure`. Unexpected rejections from an injected provider propagate as before and are never treated as `no_edit`.
