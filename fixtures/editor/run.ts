import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as vscode from "vscode";
import type { FixtureChange, FixtureSnapshot, createFoundation } from "../../src/extension.js";

async function until(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

export async function run(): Promise<void> {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(workspaceFolder, "A workspace folder must be open");
  const workspace = workspaceFolder.uri.fsPath;
  const extension = vscode.extensions.getExtension("costleya.openai-next-edit");
  assert.ok(extension, "Packaged extension must be installed");
  await extension.activate();
  const packageMain: unknown = extension.packageJSON.main;
  assert.ok(typeof packageMain === "string", "Packaged extension must declare a main entry point");
  const product = (await import(
    pathToFileURL(path.join(extension.extensionPath, packageMain)).href
  )) as { createFoundation: typeof createFoundation };
  const uri = vscode.Uri.file(path.join(workspace, "fixture.txt"));
  fs.writeFileSync(uri.fsPath, "hello");
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document);
  editor.selection = new vscode.Selection(0, 5, 0, 5);
  const snapshots: FixtureSnapshot[] = [];
  const changes: FixtureChange[] = [];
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
