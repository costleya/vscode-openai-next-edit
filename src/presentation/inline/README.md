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
      provideInlineCompletionItems: (document, position, _context, token) =>
        provide(document, position, token),
    });
  },
  range: (position) => new vscode.Range(position, position),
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
multiple cursors, while the foreground edit is bound to one cursor. Route extension dismissal and any scroll event classified as context exit
through lifecycle invalidation before retriggering. Native Escape and toolbar
rejection also need a bridge from the supported build to lifecycle invalidation
for the current item. VS Code's inline completion end-of-lifetime callback is
part of the proposed `inlineCompletionsAdditions` API. Until #3 verifies and
wires native dismissal, a native retrigger after Escape can reoffer the cached
item at the same snapshot. Native scrolling moves the
preview with its line. The provider checks the bound editor, document version,
and requested offset before returning an item. VS Code renders the string in
an empty range at the cursor and handles native acceptance.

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
4. Record the editor build, fixture text, and visual evidence on #21. Repeat
   with generated results in #20.
