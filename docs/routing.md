# Editing intent routing

The router chooses which kind of suggestion to request from the current editor
state. For example, typing on a new line below a completed function asks for a
continuation at that line. Renaming the function and moving the cursor to an
existing use asks for a next edit. A nonempty selection also asks for a next edit.

## Editor adapter

Call `chooseIntent` from `src/routing/index.ts` with:

- `fileId` using the same stable document identifier as the history tracker.
- `text` from the current document snapshot, preserving its line endings.
- `selection` with `anchor` and `active` as UTF-16 offsets into that snapshot.
- `history` from `HistoryTracker.getRecords()` in oldest-to-newest order.
- Optional `insertedSpan` for the insertion that just placed the caret inside
  its own text. Use the start and end offsets in the resulting document.
  Keep this information only for the matching editor snapshot.

Forward document changes to the tracker before capturing these inputs. Use the
editor's current selection at request time, including after cursor-only
navigation. See [Recent edit history](history.md) for the tracker contract.

The result is either `"continuation"` for insertion-oriented generation at the
cursor or `"next-edit"` for generation that can modify existing code. The
caller dispatches the request and controls its cancellation and application.

Automatic and manual continuations use the same [text span](completion.md)
even on a partially typed line. When IntelliSense guidance is enabled, the
extension waits for the actual cursor position to collect candidates before
requesting a continuation. A predicted cursor has no live completion list.
Next edits still use structured replacements and can fall back to a separate
insertion request if a proposed edit would delete existing work.

When the editor adds text on both sides of the caret in one change, such as
an opening and closing quote, the suffix has changed. The extension requests
a fresh continuation at the actual caret inside that span. A paste ending
at the caret can still match an existing suggestion. These decisions use
the changed range and caret position and apply to any inserted text.

The router uses line context and the most recent matching document snapshot.
A selection takes priority. A blank line is a continuation unless a recent
edit removed code there and left the surrounding body nonempty or removed code
outside a body. When history is missing or stale, the router uses the cursor's
current text context. These are text heuristics and may be ambiguous in comments
or unusual syntax.
