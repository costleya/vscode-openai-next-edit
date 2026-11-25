# Recent edit history

History records preserve the direction of an edit. The before snapshot is the
document text immediately before the recorded change, and the after snapshot
is the observed result. Consumers can use this order to distinguish a renamed
declaration from the old spelling that may still appear at its use sites.

The default request budget is 15 records and 12,000 changed UTF-16 code units.
Both removed and inserted text count toward the budget. A character budget of
zero disables history for requests. Use the recorded changes when constructing
requests, since unchanged text in the full snapshots does not count toward the
changed-text budget.

The editor adapter needs stable file IDs, such as URI strings. Seed it with the
exact text of open documents, forward each content change as a single event,
and supply the text observed after the event. Changes in a batch use offsets
into the same before snapshot. Pass changes in VS Code event order. Changes
at the same old offset appear in reverse order in the resulting text.
Preserve the editor's line endings so those
offsets agree with the snapshots.

Undo and redo come from the editor's event reason. Selection edits and
assistant acceptance require evidence from the host, captured against the
document and operation that produced the change. Otherwise the shape of the
content change determines whether it is an insertion, deletion, or replacement.

## Wiring the editor

Create one `HistoryTracker` per editor session. Call `open(fileId, text)` when
seeding a document, `record(event)` on a content change, and `close(fileId)`
when the document closes. Call `switchActiveFile()` on active editor changes
to end the current typing burst even when the other editor makes no edits.

Supply an event timestamp in milliseconds to enable coalescing. Adjacent
forward insertions in the same file can merge when their timestamps are at
most one second apart. Other changes remain separate records. The
`getRecords()` result is ordered oldest to newest and detached from the
tracker. Each record has `fileId`, `kind`, `beforeText`, `afterText`, and
`changes` containing `offset`, `removedText`, and `insertedText`.

The host must connect these calls to its document and active-editor events,
pass request limits as `maxRecords` and `maxCharacters`, and serialize only
the relevant change details. The tracker retains whole snapshots for the
bounded record set and a baseline for each open document.

When a single edit exceeds the character budget, the tracker drops that
file's retained records and uses the observed after text as its new baseline.
History for other files stays available. A full-document replacement counts
the full removed and inserted text, including when the editor reports a line
ending conversion in that form.

## Acknowledging a native assistant edit

For a native edit whose command acknowledgement is pending, pass
`provisional: true` in the change event and save the receipt returned by
`record(event)`. The record initially has its inferred user classification.
A provisional record creates a typing burst boundary on both sides, so its
receipt always identifies that event alone.

After the native command acknowledges acceptance, call
`classifyAssistant(receipt)`. A successful call returns `true` and changes
only that record's kind to `assistant`. Its position, snapshots and change
details stay intact, including when newer user edits have arrived. Repeating
the acknowledgement succeeds while the record is retained.

Receipts are opaque and tracker-specific. Disabled history, invalid events
and omitted changes return no receipt. A receipt expires when its record is
evicted, its file's history is invalidated, or the file closes. Ordinary
typing coalescing replaces the prior record and expires its prior receipt,
returning a fresh receipt for the aggregate. Only provisional records are
eligible for acknowledgement, and undo and redo remain ineligible.

The editor adapter owns correlation between native acceptance tokens and
receipts. It must acknowledge the exact receipt associated with the matching
native change event.

## Purging an excluded file

Call `purge(fileId: string): void` when a file becomes excluded from context.
It removes that file's retained history, baseline, receipt lifecycle, and
pending typing burst. Repeated calls are safe. Other files retain their
history, receipts, and typing bursts.

A later `open(fileId, text)` establishes a fresh baseline. Without an explicit
open, the first observed change establishes its after text as the baseline
and produces no history record. Ordinary `close(fileId)` continues to retain
history for an unchanged reopen.
