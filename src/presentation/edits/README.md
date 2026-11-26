# Edit previews

## Registration

Create one `createVSCodeEditPreview` per foreground coordinator. Pass the
extension host's `vscode` API, a document `selector`, the coordinator's live `snapshot` reader, an
`editorForSnapshot` resolver keyed by editor instance, and callbacks delegating
`navigate` and `invalidate` to the coordinator. Construct the callbacks before
registering commands so the adapter and coordinator can reference each other.
Wire the adapter's `present`, `clear`, and `reveal` into the foreground host.
Register the contributed navigation command with the adapter's `navigate`
callback. Dispose both objects on deactivation.

The adapter registers a native inline completion provider and returns items
with `isInlineEdit: true`, the complete target range and replacement, and a
`showRange` covering the request cursor and target. VS Code owns rendering of
insertions, deletions and multiline replacements. The extension host should
route only edits assigned to this provider, leaving insertion ghost text
dispatch to issue #21. Invalidate on editor context or text focus loss,
including transitions that leave the same active editor and window. Those
transitions require a host focus signal.

Navigation only changes the live selection and scroll position. VS Code owns
native preview layout and scrolling behavior. Unrelated selection changes
invalidate the captured preview. Native Tab navigation can land within the
original range after VS Code minimizes its diff, or at the preceding line end
for a multiline insertion. The coordinator adopts that selection after
revalidating the complete snapshot. VS Code reports these moves with an
undefined selection event kind. A move from another extension with the same
kind and destination is indistinguishable through this API.

Native acceptance applies the original range and replacement inside VS Code.
The adapter places the cursor at the optional `postApplyCursor`, a UTF-16 offset
in the resulting document, or at the replacement end when omitted. It adjusts
the offset for document line-ending normalization. Its
`onDidAccept(edit, snapshot, receipt)` callback reports the normalized applied
edit and verified resulting version to the host for bookkeeping. The host must
acknowledge that receipt without applying the replacement again. Full
activation wiring remains pending.

## Proposed API

Declare `inlineCompletionsAdditions` in the extension manifest and launch with
`--enable-proposed-api costleya.openai-next-edit`. The adapter targets the
[VS Code 1.105 proposal](https://github.com/microsoft/vscode/blob/1.105.0/src/vscode-dts/vscode.proposed.inlineCompletionsAdditions.d.ts).
The native inline-edit path supports multiline target ranges in that build.
Proposed API compatibility and visual behavior must be checked for every
supported editor build. Marketplace publication is restricted for extensions
using proposed APIs.

## Supported-editor fixture checks

Run these checks after the extension foundation wires the adapter and navigation
command into the supported VS Code build. Use a synthetic writable file and a controlled complete
result so the expected target, text, and cursor are known. Record the VS Code
version and commit, editor width, theme, command used, screenshots, and exact
document and cursor observations. Record generated-result runs separately from
controlled fixture checks.

| Fixture                                                                                                                                                                                                                 | Expected observation                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Replace `oldName` with `newName` inside a line with other code.                                                                                                                                                         | The preview identifies the precise old span and complete replacement. Accepting changes only that span.                                                                                                                                                |
| Delete two lines, including their line breaks.                                                                                                                                                                          | The preview identifies both removed lines and shows the deletion. Accepting preserves the following line.                                                                                                                                              |
| Replace a line with several indented lines, including a blank line and a line wider than the editor. Repeat with an insertion.                                                                                          | At narrow editor widths the complete proposed text is readable, including indentation and the long line. The source stays unchanged until acceptance.                                                                                                  |
| Place the target several screenfuls below the request cursor. Supply a `postApplyCursor` distinct from the target start and replacement end. Repeat with the field omitted.                                             | The navigation command moves the selection and scrolls to the target without changing the document. The preview survives the resulting events. Acceptance places the cursor at the specified post-edit offset, or at the replacement end when omitted. |
| Repeat the distant fixture, then move the cursor elsewhere, scroll away after target navigation, switch to a split of the same file, switch files, move focus to the terminal, or dismiss. Start fresh for each action. | Obsolete decorations and preview content clear. No preview appears in the other editor.                                                                                                                                                                |
| Change the document version or make the destination ineligible just before navigating or accepting.                                                                                                                     | The preview clears and the stale edit cannot apply.                                                                                                                                                                                                    |

Fixture status is pending the supported editor integration.
