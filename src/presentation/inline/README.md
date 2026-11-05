# Native inline insertion preview

Register one adapter per extension session. The foreground coordinator calls
`present(edit, snapshot)` once it has a complete insertion and `clear()` on
invalidation. A fixture request can return the same `ForegroundEdit` shape
from the coordinator's request callback. Pass the text through exactly as
validated by the completion path, including indentation and line breaks.

The activation owner supplies the real VS Code registration and uses the same
editor ID function when capturing foreground snapshots and reading the active
editor. Compile this wiring against `@types/vscode` for the supported editor
version.

```ts
const inline = registerInlinePresentation<vscode.Position, vscode.Range, vscode.TextDocument>({
  activeEditor() {
    const editor = vscode.window.activeTextEditor;
    if (editor?.selections.length === 1) {
      return { document: editor.document, id: editorId(editor) };
    }
    return undefined;
  },
  register(provide) {
    return vscode.languages.registerInlineCompletionItemProvider(selector, {
      provideInlineCompletionItems(document, position, context, token) {
        const selected = context.selectedCompletionInfo;
        return provide(
          document,
          position,
          token,
          selected && {
            range: {
              start: document.offsetAt(selected.range.start),
              end: document.offsetAt(selected.range.end),
            },
            text: selected.text,
          },
        );
      },
    });
  },
  range: (start, end) => new vscode.Range(start, end),
  show: () => runEditorCommand("editor.action.inlineSuggest.trigger"),
  hide(id) {
    const editor = vscode.window.activeTextEditor;
    if (vscode.window.state.focused && editor && editorId(editor) === id) {
      runEditorCommand("editor.action.inlineSuggest.hide");
    }
  },
});
context.subscriptions.push(inline);
```

`runEditorCommand` dispatches through `vscode.commands.executeCommand` and handles
command rejection in the extension host. The native hide command targets the
focused code editor and may focus it. The guard checks the active text editor
and window focus before dispatch. Verify cleanup when focus or editor identity
changes, including in split and embedded editors. Use `inline.present` for insertion
previews and `inline.clear` when the lifecycle clears or switches presentation
kind. Bind editor and document events to lifecycle invalidation. Mark editors with
multiple selections ineligible when capturing the snapshot, and invalidate
when a secondary selection changes. VS Code can apply a native completion at
multiple cursors, while the foreground edit is bound to one cursor. Route
extension dismissal and any scroll event classified as context exit through
lifecycle invalidation before retriggering. Native Escape and toolbar
rejection also need a bridge from the supported build to lifecycle invalidation
for the current item. VS Code's inline completion end-of-lifetime callback is
part of the proposed `inlineCompletionsAdditions` API. Until #3 verifies and
wires native dismissal, a native retrigger after Escape can reoffer the cached
item at the same snapshot. Native scrolling moves the
preview with its line. The provider checks the bound editor, document version,
and requested offset before returning an item.

With the suggest widget closed, the item has an empty range at the cursor.
With the widget open, the adapter reconciles the canonical insertion against
the selected completion on every provider request. It returns an item only
when the selected range and text can represent the same final document. The
native item carries the exact replacement range and text for native acceptance.
A custom accept command must bind to that same advertised item and revalidate
its document and widget selection before applying it. Widget refresh, native
commit and custom acceptance dispatch still need verification in the supported
VS Code host. The provider can return an exact edit that VS Code suppresses.
The API documents a prefix filter for the text being replaced. VS Code 1.144.0
can also trim the selected edit and the inline edit to different start offsets
before comparing them. Check both cases with a widget range that extends past
the cursor. For example, place the cursor after the `f` in `foo`, insert
`o`, and select a widget item replacing all of `foo` with `fo`. The
adapter returns the whole range with `fooo`, while 1.144.0 can suppress
the preview because the two trimmed starts differ.

## Native post-commit acknowledgement

The activation host can supply `nativeCommit` with the registered internal
command ID and a synchronous `prepare(candidate)` callback. The callback
receives the before snapshot and the exact UTF-16 edit represented by the item,
including any reconciled widget replacement. It can decline by returning
`undefined`. Otherwise it returns a publication callback and leaves the
previous acceptance token intact during preparation. A provider request can
return an item without VS Code rendering or accepting it. The acceptance
owner controls token issuance, lifetime, and deduplication.

The advertised edit preserves the canonical cursor even when the widget
replacement includes suffix text past that cursor. The host must decline the
item if it cannot preserve the advertised cursor on a native commit.

The provider calls the publication callback only if the preview is still
current and the request is active. Pass its predicate to the controller as in
`prepare: ({ edit, snapshot }) => (isCurrent) => controller.observePreview(edit, snapshot, isCurrent)`.
The controller checks the predicate again after reading the live editor.
A canceled request leaves the token for the last returned item intact.

The adapter includes the returned token as the sole command argument and
keeps the edit and snapshot out of command arguments. When the host omits
`nativeCommit`, the tokenless item carries only the text and range. Cursor
placement in that mode follows the editor's default behavior. If
explicit acceptance is pending, the host can request the preview again
after the command settles.

Register the handler during activation and validate the incoming argument
before resolving it. VS Code runs the inline item's command after native
insertion. Capture the after snapshot when handling the command, then send
the token and available commit evidence to the acceptance controller. Treat
command delivery as a claim. The acceptance bridge must verify the exact
document transition and consume each token at most once. The handler never
applies the edit itself. A document or selection event may clear the preview
before the command arrives, so the acceptance bridge owns any pending token. The custom accept command follows its own
pre-mutation path.

## Supported-build verification pending

Run the fixture through the registered provider in the supported Extension
Development Host after #3 supplies the activation harness. Enable inline
suggestions and isolate the fixture provider for the capture.

1. On an indented line with text to the right of the cursor, request a
   single-line insertion. Capture the preview and confirm acceptance preserves
   the suffix.
2. On a blank indented line inside a function, request a complete insertion
   such as `const value = read();\n    return value;` at column 4. Capture all
   lines before accepting. Check indentation, legibility, and clipping.
3. Repeat with focus loss, selection movement, scrolling away and back,
   dismissal, editor splits, switching documents, and document changes. Check
   that a cleared item cannot reappear without a new lifecycle publication.
4. With the suggest widget open, repeat with a compatible word replacement,
   a typed-through remainder, and multiline text. Change and close the widget
   selection, then verify the preview and the final document after acceptance.
5. Accept a tokenized inline item natively and verify command delivery, event
   ordering, and that duplicate delivery cannot repeat acceptance effects.
   Try native widget acceptance separately from the extension accept command.
6. Record the editor build, fixture text, and visual evidence on #21. Repeat
   with generated results in #20.
