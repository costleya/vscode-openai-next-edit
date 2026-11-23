# Completion

`requestCompletion` accepts a bounded outbound editor snapshot with a required top-level `languageId` supplied by the host as completion metadata and returns an insertion at the absolute UTF-16 cursor offset, or `undefined`. It requires a collapsed selection at a valid cursor boundary. Only the active language and up to 24,000 UTF-16 units before and 8,000 after the cursor are sent as JSON; paths, diagnostics, and related files are omitted. The provider receives the cancellation signal and a result arriving after cancellation is discarded.

Only completed text responses are considered. Structured refusals and other provider failures produce no suggestion. Empty or whitespace-only responses, fences, control characters, invalid surrogate pairs, obvious context echoes, and incompatible line endings are rejected. Text that passes these checks is inserted verbatim without rewriting surrounding content. The checks can reject legitimate text and do not establish syntactic correctness.

Hosts should supply the optional `eol` value (`"\n"` or `"\r\n"`) from the editor, especially when the bounded snapshot has no line ending. Without it, line endings are inferred from the snapshot, defaulting to LF. The prompt and response validation use the selected convention.
