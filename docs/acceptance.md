# Suggestion acceptance

The acceptance controller wraps the foreground coordinator. Feed the edit and
snapshot from the coordinator's `present` callback into `observePreview`.
Delegate the host's `invalidate` callback to the coordinator. Wrap its
`accept` method to return the applied document version captured by the editor
mutation callback, or `false` if the coordinator declines the edit. The coordinator remains responsible for validating the active
preview against the editor snapshot at acceptance time.

## Editor adapter

The command handler should route eligible acceptance through the controller.
The coordinator's `apply` callback must synchronously enqueue a single versioned
replacement of the advertised UTF-16 range with the complete advertised text.
Check the bound editor and document at the mutation boundary. Place the cursor
after the replacement and group the replacement into one undo step. Report
success only when the edit was applied. Register the accept command as the
pre-mutation entry point. A native inline item that VS Code commits directly
requires a separate post-commit acknowledgement adapter.

Use the acceptance keybinding contributions when wiring the extension
manifest. Publish their context keys from the live preview and editor state.
Clear those keys when a preview becomes stale. While the suggest widget is
visible, tie the inline preview to its selected completion. On alternate
acceptance, reconcile that selection as part of the one replacement. If the
selection changes, invalidate the preview and its keybinding eligibility.
Independently committing the widget item can change the document before the
advertised edit is applied.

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
The host can stage the candidate and route it through the foreground
coordinator's trigger pipeline. Bind that route to the staged candidate so
its request callback returns the precomputed edit. Clear staging when the
trigger settles or becomes stale. A queue-only trigger must end if its
candidate becomes ineligible. It must never fall through to inference.
An empty queue requires no request.

Verify native commit, keyboard dispatch, cursor and undo/redo behavior, and
widget coexistence in VS Code when the editor adapters are available.
