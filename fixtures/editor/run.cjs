const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

async function until(predicate, description) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function run() {
  const workspace = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const extension = vscode.extensions.getExtension("costleya.openai-next-edit");
  assert.ok(extension, "Packaged extension must be installed");
  await extension.activate();
  const product = require(path.join(extension.extensionPath, extension.packageJSON.main));
  const uri = vscode.Uri.file(path.join(workspace, "fixture.txt"));
  fs.writeFileSync(uri.fsPath, "hello");
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document);
  editor.selection = new vscode.Selection(0, 5, 0, 5);
  const snapshots = [];
  const changes = [];
  const fixture = product.createFoundation(
    vscode,
    async (snapshot) => {
      snapshots.push(snapshot);
      return { text: " world", range: { start: 5, end: 5 } };
    },
    (change) => changes.push(change),
  );
  try {
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
    await until(() => snapshots.length > 0, "controlled inline request");
    assert.equal(snapshots[0].uri, uri.toString());
    assert.equal(snapshots[0].text, "hello");
    assert.equal(snapshots[0].cursor, 5);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(0, 0, 0, 5), "goodbye");
    assert.equal(await vscode.workspace.applyEdit(edit), true);
    await until(() => changes.length > 0, "document change event");
    assert.equal(document.getText(), "goodbye");
    assert.equal(changes[0].uri, uri.toString());
    assert.deepEqual(changes[0].changes, [{ rangeOffset: 0, rangeLength: 5, text: "goodbye" }]);
    fixture.dispose();
    const count = changes.length;
    const second = new vscode.WorkspaceEdit();
    second.insert(uri, new vscode.Position(0, 7), "!");
    assert.equal(await vscode.workspace.applyEdit(second), true);
    assert.equal(document.getText(), "goodbye!");
    assert.equal(changes.length, count);
    fs.writeFileSync(path.join(workspace, "receipt.json"), JSON.stringify({ status: "passed" }));
  } finally {
    fixture.dispose();
  }
}

exports.run = run;
