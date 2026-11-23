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

Forward document changes to the tracker before capturing these inputs. Use the
editor's current selection at request time, including after cursor-only
navigation. See [Recent edit history](history.md) for the tracker contract.

The result is either `"continuation"` for insertion-oriented generation at the
cursor or `"next-edit"` for generation that can modify existing code. The
caller dispatches the request and controls its cancellation and application.

The router uses line context and the most recent matching document snapshot.
A selection takes priority. A blank line is a continuation unless a recent
edit removed code there and left the surrounding body nonempty or removed code
outside a body. When history is missing or stale, the router uses the cursor's
current text context. These are text heuristics and may be ambiguous in comments
or unusual syntax.
