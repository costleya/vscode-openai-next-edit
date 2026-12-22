# Installed-editor acceptance

From the repository root, package the extension and run it in a disposable VS Code profile. Keep the test window focused.

```sh
vp run package:vsix
vp run test:editor ./openai-next-edit.vsix
```

Append the path to a `code` CLI to select a particular editor build. To run only the first native multiline acceptance check, prefix the second command with `NEXT_EDIT_NATIVE_INLINE_ONLY=1`. Use `NEXT_EDIT_STREAM_EDITOR=1` for the streaming keyboard scenario.

Use `NEXT_EDIT_FIM_ONLY=1` to run the completion checks on their own.
These use controlled responses to test native acceptance, typing during
a pending request, and rejection of suggestions that repeat the lines
around a blank cursor position.

The runner prints an evidence directory. Open `workspace/receipt.json` for the result. For a native inline failure, open `workspace/native-inline-acceptance.json` and compare the first invalidation with the document version, changed range, cursor, and commit command for that request.

For manual release checks, launch the [synthetic workspace](../acceptance/fixtures/) with `bash acceptance/launch.sh ./openai-next-edit.vsix code`. Record the editor and extension builds, action, expected result, and observed result in the relevant issue. The [release scenario matrix](https://github.com/costleya/vscode-openai-next-edit/blob/993f28699763a915833c617e2f48414edda6046d/docs/installed-editor-acceptance.md#scenario-matrix) lists the cases.
