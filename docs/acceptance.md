# Suggestion acceptance

The acceptance controller wraps the foreground coordinator. Feed the edit and
snapshot from the coordinator's `present` callback into `observePreview`.
Delegate the host's `invalidate` callback to the coordinator. Wrap its
`accept` method to return the applied document version captured by the editor
mutation callback, or `false` if the coordinator declines the edit. The
coordinator validates the active preview against the editor snapshot at
command acceptance time.

## Editor adapter

The command handler should route eligible acceptance through the controller.
The coordinator's `apply` callback must synchronously enqueue a single versioned
replacement of the advertised UTF-16 range with the complete advertised text.
Check the bound editor and document at the mutation boundary. Honor the edit's
`postApplyCursor` UTF-16 offset in the resulting document when provided. Otherwise, place the cursor
after the inserted text. Group the replacement into one undo step. Report
success only when the edit was applied. Register the accept command as the
pre-mutation entry point.

## Native inline commits

Attach the token returned by `observePreview` to the native inline item.
Publish a native inline item only when a token is returned. If a preview was
observed while command acceptance was pending, present it again after the
command settles to obtain a native token.
For a native provider request, pass its current-request predicate as the
third argument to `observePreview`. The controller checks it after reading
the editor snapshot, before replacing the previous preview and token.
Capture the actual content change and its before and after snapshots in the
editor adapter. Once the native commit command identifies the item, call
`acknowledgeNative(token, { before, after, edit })` with that evidence.
The controller verifies the current token, the exact advertised edit, and
the resulting live snapshot. The final selection must be collapsed at the
advertised `postApplyCursor` or at the end of the inserted text when omitted.
A successful acknowledgement consumes the token, records the assistant edit,
and enables the rewrite guard.

The adapter must preserve the preview token while correlating the native
commit and its document and cursor events. Invalidate on independent changes,
including an unrelated edit between the commit and acknowledgement. Call
`acknowledgeNative` only with evidence of the actual editor mutation. An
item command by itself provides identity, while the document change
provides the replacement evidence.

Use the acceptance keybinding contributions when wiring the extension
manifest. Publish their context keys from the live preview and editor state.
Clear those keys when a preview becomes stale. While the suggest widget is
visible, tie the inline preview to its selected completion. On alternate
acceptance, reconcile that selection as part of the one replacement. If the
selection changes, invalidate the preview and its keybinding eligibility.
Independently committing the widget item can change the document before the
advertised edit is applied. When the native bridge advertises a reconciled
replacement, the command adapter must apply that same range and text before
returning a successful receipt.

## History and speculation

Use the accepted outcome to record the actual replacement in edit history and
notify anticipation. Mark the corresponding document and cursor events as
part of acceptance so they do not invalidate the dependent queue midway
through the operation. Send independent editor changes to `invalidate`.
Send Escape to `dismiss` and cancel dependent speculative work through the
host callback.

Pass automatic candidates through `allowsAutomatic` before publication.
Manual requests bypass this filter. The guard uses the resulting document
identity and the accepted range, so changes to the document release the guard
and automatic edits elsewhere in the same document remain possible.

The queue holds precomputed suggestions bound to expected snapshots. The
controller offers a matching candidate to `publishQueued` after acceptance.
Wire the host callback as
`publishQueued: ({ snapshot, edit }) => coordinator.publish(snapshot, edit)`
using the snapshot-bound publication API from issue #12. The coordinator
stages the preview directly without context collection or inference.
An empty queue requires no request.

Verify native commit, keyboard dispatch, cursor and undo/redo behavior, and
widget coexistence in VS Code when the editor adapters are available.
