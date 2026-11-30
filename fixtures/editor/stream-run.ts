import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { until } from "./until.js";

let tracePath: string | undefined;
function trace(event: string, detail: object = {}): void {
  if (tracePath)
    fs.appendFileSync(tracePath, JSON.stringify({ at: Date.now(), event, ...detail }) + "\n");
}

/** This socket never connects. Its events exercise the installed product's real transport. */
class ControlledSocket extends EventTarget {
  static readonly OPEN = 1;
  readonly readyState = 1;
  static current: ControlledSocket | undefined;
  static wireError: string | undefined;
  closed = false;
  sent = 0;

  constructor(url: string, options: { headers: Record<string, string> }) {
    super();
    assert.equal(url, "wss://api.openai.com/v1/responses");
    assert.equal(options.headers.Authorization, "Bearer fixture-only-no-network");
    ControlledSocket.current = this;
  }

  send(data: string): void {
    const payload = JSON.parse(data) as {
      type: string;
      model: string;
      service_tier: string;
      text: {
        format: {
          type: string;
          strict: boolean;
          schema: { type: string; properties: { edits: { type: string; maxItems: number } } };
        };
      };
    };
    try {
      assert.equal(payload.type, "response.create");
      assert.equal(payload.model, "gpt-6.1-terra");
      assert.equal(payload.service_tier, "fast");
      const { format } = payload.text;
      assert.equal(format.type, "json_schema");
      assert.equal(format.strict, true);
      assert.equal(format.schema.type, "object");
      assert.equal(format.schema.properties.edits.type, "array");
      assert.equal(format.schema.properties.edits.maxItems, 3);
    } catch (error) {
      ControlledSocket.wireError = error instanceof Error ? error.message : String(error);
      trace("wire-error", { error: ControlledSocket.wireError });
      throw error;
    }
    this.sent++;
    trace("socket-send", { count: this.sent });
    this.message({ type: "response.created", response: { id: "fixture-response" } });
    this.message({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "fixture-item", type: "message", role: "assistant" },
    });
  }

  message(value: object): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }

  delta(delta: string): void {
    trace("socket-delta", { closed: this.closed, listeners: "message", length: delta.length });
    this.message({
      type: "response.output_text.delta",
      response_id: "fixture-response",
      item_id: "fixture-item",
      output_index: 0,
      content_index: 0,
      delta,
    });
  }

  close(): void {
    this.closed = true;
    trace("socket-close");
    if (tracePath) fs.writeFileSync(path.join(path.dirname(tracePath), "socket-closed"), "closed");
    this.dispatchEvent(new Event("close"));
  }
}

export async function run(): Promise<void> {
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(workspace);
  tracePath = path.join(workspace, "stream-events.jsonl");
  assert.equal(
    fs.readFileSync(path.join(workspace, ".next-edit-fixture"), "utf8"),
    "controlled-editor-fixture-v1",
  );
  assert.equal(
    vscode.workspace.getConfiguration("nextEditEditorFixture").inspect("disposableProfile")
      ?.globalValue,
    true,
  );
  const originalSocket = globalThis.WebSocket;
  const originalKey = process.env.OPENAI_API_KEY;
  globalThis.WebSocket = ControlledSocket as unknown as typeof WebSocket;
  process.env.OPENAI_API_KEY = "fixture-only-no-network";
  const receiptPath = path.join(workspace, "receipt.json");
  const stage = (name: string, instructions: string) => {
    trace("stage", { name });
    fs.writeFileSync(
      path.join(workspace, "visual-stage.json"),
      JSON.stringify({ name, instructions }, null, 2),
    );
  };
  try {
    const extension = vscode.extensions.getExtension("costleya.openai-next-edit");
    assert.ok(extension);
    await extension.activate();
    const uri = vscode.Uri.file(path.join(workspace, "stream-fixture.ts"));
    const original =
      "const amount = 1;\nconsole.log(amount + 1);\nconsole.log(amount + 2);\nconsole.log(amount + 3);\n";
    fs.writeFileSync(uri.fsPath, original);
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document);
    const documentEvents = vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document === document)
        trace("document-change", { version: document.version, text: document.getText() });
    });
    const selectionEvents = vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.textEditor === editor)
        trace("selection-change", {
          line: editor.selection.active.line,
          character: editor.selection.active.character,
        });
    });
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
    await until(() => vscode.window.state.focused, "focused editor");
    assert.ok(await editor.edit((edit) => edit.replace(new vscode.Range(0, 6, 0, 12), "total")));
    const initial = original.replace("const amount", "const total");
    assert.equal(document.getText(), initial);
    const settledSelection = new vscode.Selection(0, 6, 0, 6);
    if (!editor.selection.isEqual(settledSelection)) {
      const settled = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          listener.dispose();
          reject(new Error("Timed out waiting for setup selection"));
        }, 10_000);
        const listener = vscode.window.onDidChangeTextEditorSelection((event) => {
          if (
            event.textEditor === editor &&
            event.selections.length === 1 &&
            event.selections[0]?.isEqual(settledSelection)
          ) {
            listener.dispose();
            clearTimeout(timer);
            resolve();
          }
        });
      });
      editor.selection = settledSelection;
      await settled;
    }
    trace("manual-trigger");
    void vscode.commands.executeCommand("openaiNextEdit.requestSuggestion");
    await until(
      () => ControlledSocket.current?.sent === 1 || !!ControlledSocket.wireError,
      "product request",
    );
    if (ControlledSocket.wireError)
      throw new Error(`Incorrect request shape: ${ControlledSocket.wireError}`);
    const socket = ControlledSocket.current!;
    const step = (index: number) =>
      JSON.stringify({
        kind: "edit",
        anchor: `console.log(amount + ${index});`,
        occurrence: 0,
        replacement: `console.log(total + ${index});`,
      });
    socket.delta(`{"edits":[${step(1)}`);
    stage(
      "first",
      "Wait for the first preview, then press Tab once. The server terminal response remains withheld.",
    );
    const first = initial.replace("console.log(amount + 1);", "console.log(total + 1);");
    await until(() => document.getText() === first, "first physical Tab");
    assert.equal(socket.closed, false, "First Tab must work before terminal response");
    socket.delta(`,${step(2)}`);
    stage("second", "Wait for the second preview, then press Tab once.");
    const second = first.replace("console.log(amount + 2);", "console.log(total + 2);");
    await until(() => document.getText() === second, "second physical Tab");
    assert.equal(socket.sent, 1, "Both edits must come from one request");
    socket.delta(`,${step(3)}`);
    stage(
      "dismiss",
      "Wait for the third preview. Press Escape, then Tab. Create continue-dismiss in the workspace after observing the result.",
    );
    await until(
      () => fs.existsSync(path.join(workspace, "continue-dismiss")),
      "dismissal observation",
    );
    await until(() => socket.closed, "dismissal to cancel the stream");
    assert.ok(
      !document.getText().includes("console.log(total + 3);"),
      "Dismissed edit must not apply",
    );
    assert.equal(socket.sent, 1);
    documentEvents.dispose();
    selectionEvents.dispose();
    fs.writeFileSync(
      receiptPath,
      JSON.stringify(
        {
          status: "passed",
          editor: vscode.version,
          extensionId: extension.id,
          extensionVersion: extension.packageJSON.version,
          requests: socket.sent,
          observations: [
            "two physical Tabs applied ordered streamed edits before terminal response",
            "Escape cancelled stream and subsequent Tab did not apply the third edit",
          ],
        },
        null,
        2,
      ),
    );
  } catch (error) {
    try {
      const diagnostics = await vscode.workspace.openTextDocument(
        vscode.Uri.parse("next-edit-diagnostics:/suggestions.jsonl"),
      );
      fs.writeFileSync(path.join(workspace, "diagnostics.jsonl"), diagnostics.getText());
    } catch (diagnosticError) {
      trace("diagnostics-error", { error: String(diagnosticError) });
    }
    fs.writeFileSync(
      receiptPath,
      JSON.stringify(
        { status: "failed", error: error instanceof Error ? error.stack : String(error) },
        null,
        2,
      ),
    );
    throw error;
  } finally {
    globalThis.WebSocket = originalSocket;
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
  }
}
