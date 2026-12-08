import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { SessionObservation } from "../../../src/shared/contracts.js";
import { actOnDisplayedInline } from "../inline.js";
import { until } from "../until.js";
import { selectionChanged, type FixtureSetup } from "./fixture-setup.js";

export async function runFimFixture(
  { workspace, product, makeContext, observations, extension }: FixtureSetup,
  priorRequests = 0,
) {
  // Force the provider's HTTP fallback and return controlled responses without network access.
  const previousSocket = globalThis.WebSocket;
  const previousFetch = globalThis.fetch;
  let fimRequests = 0;
  const bodyBefore = "function sayHello() {\n    \n}\n";
  const bodyAfter = 'function sayHello() {\n    console.log("Hello!");\n}\n';
  let bodyPayload: { input: unknown; text?: { format?: unknown } } | undefined;
  try {
    globalThis.WebSocket = class {
      constructor() {
        throw new Error("Controlled fixture disables sockets");
      }
    } as unknown as typeof WebSocket;
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== "https://api.openai.com/v1/responses") return previousFetch(input, init);
      fimRequests++;
      let text: string;
      if (fimRequests <= 2) {
        text = JSON.stringify({
          edit: {
            anchor: "const value = ",
            occurrence: 0,
            replacement: fimRequests === 1 ? "const value = 42 + * 2" : "const value = 42",
          },
        });
      } else {
        bodyPayload = JSON.parse(String(init?.body));
        text = 'console.log("Hello!");';
      }
      return new Response(
        JSON.stringify({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text }],
            },
          ],
        }),
      );
    };
    const fimUri = vscode.Uri.file(path.join(workspace, "syntax-fixture.ts"));
    fs.writeFileSync(fimUri.fsPath, "const value = ");
    const fimDocument = await vscode.workspace.openTextDocument(fimUri);
    const fimEditor = await vscode.window.showTextDocument(fimDocument);
    await vscode.commands.executeCommand("workbench.action.focusWindow");
    await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
    await until(() => vscode.window.state.focused, "focused fixture window");
    const fimPosition = fimDocument.positionAt(fimDocument.getText().length);
    const fimSelection = new vscode.Selection(fimPosition, fimPosition);
    if (!fimEditor.selection.isEqual(fimSelection)) {
      const changed = selectionChanged(fimEditor, [fimSelection]);
      fimEditor.selection = fimSelection;
      await changed;
    }
    const fimDiagnostics: SessionObservation[] = [];
    const fimSession = product.createExtensionSession(vscode, makeContext(), {
      observeDiagnostic: (event) => {
        fimDiagnostics.push(event);
      },
    });
    try {
      await fimSession.trigger("automatic");
      assert.equal(
        fimRequests,
        1,
        `FIM diagnostics: ${JSON.stringify(fimDiagnostics)}; focused=${vscode.window.state.focused}`,
      );
      await vscode.commands.executeCommand("openaiNextEdit.acceptSuggestion");
      assert.equal(fimDocument.getText(), "const value = ", "Invalid syntax must not be accepted");
      await fimSession.trigger("automatic");
      assert.equal(fimRequests, 2);
      const validRequest = fimDiagnostics
        .filter((event) => event.scopeKind === "automatic" && event.stage === "eligibility")
        .at(-1);
      assert.ok(validRequest, "The valid request must have a diagnostic scope");
      assert.equal(fimDocument.getText(), "const value = ", "Preview must preserve document bytes");
      await actOnDisplayedInline(fimDiagnostics, validRequest.requestId, async () =>
        vscode.commands.executeCommand("editor.action.inlineSuggest.commit"),
      );
      await until(() => fimDocument.getText() === "const value = 42", "native valid insertion");
      assert.equal(fimDocument.getText(), "const value = 42", "Valid retry must be accepted");
      observations.push(
        "structured cursor response rejects invalid syntax and displays and accepts a valid retry natively",
      );
      fimSession.dispose();
      const bodyUri = vscode.Uri.file(path.join(workspace, "say-hello.ts"));
      fs.writeFileSync(bodyUri.fsPath, bodyBefore);
      const bodyDocument = await vscode.workspace.openTextDocument(bodyUri);
      const bodyEditor = await vscode.window.showTextDocument(bodyDocument);
      const startSelection = new vscode.Selection(0, 0, 0, 0);
      if (!bodyEditor.selection.isEqual(startSelection)) {
        const changed = selectionChanged(bodyEditor, [startSelection]);
        bodyEditor.selection = startSelection;
        await changed;
      }
      const bodyDiagnostics: SessionObservation[] = [];
      const bodySession = product.createExtensionSession(vscode, makeContext(), {
        observeDiagnostic: (event) => {
          bodyDiagnostics.push(event);
        },
      });
      try {
        const bodySelection = new vscode.Selection(1, 4, 1, 4);
        if (!bodyEditor.selection.isEqual(bodySelection)) {
          const changed = selectionChanged(bodyEditor, [bodySelection]);
          bodyEditor.selection = bodySelection;
          await changed;
        }
        await until(() => fimRequests >= 3, "automatic request after moving into the body");
        assert.equal(fimRequests, 3, "Moving into the body must request a fresh completion");
        assert.ok(bodyPayload);
        assert.equal(bodyPayload.text?.format, undefined, "Body insertion uses plain text output");
        assert.ok(JSON.stringify(bodyPayload.input).includes("sayHello"));
        const bodyRequest = bodyDiagnostics.find(
          (event) => event.scopeKind === "automatic" && event.stage === "eligibility",
        );
        assert.ok(bodyRequest, "The body request must have an automatic diagnostic scope");
        assert.equal(bodyDocument.getText(), bodyBefore, "Preview must preserve the function");
        await actOnDisplayedInline(bodyDiagnostics, bodyRequest.requestId, async () =>
          vscode.commands.executeCommand("editor.action.inlineSuggest.commit"),
        );
        await until(() => bodyDocument.getText() === bodyAfter, "native function body acceptance");
        observations.push(
          "automatic plain-text completion displays and is accepted inside sayHello",
        );
      } catch (error) {
        fs.writeFileSync(
          path.join(workspace, "body-diagnostics.json"),
          JSON.stringify(
            {
              fimRequests,
              bodyDiagnostics,
              focused: vscode.window.state.focused,
              selection: bodyEditor.selection,
            },
            null,
            2,
          ),
        );
        throw error;
      } finally {
        bodySession.dispose();
      }
    } finally {
      fimSession.dispose();
    }
  } finally {
    globalThis.WebSocket = previousSocket;
    globalThis.fetch = previousFetch;
  }
  return {
    status: "passed",
    editor: vscode.version,
    extensionId: extension.id,
    extensionVersion: extension.packageJSON.version,
    requests: priorRequests + fimRequests,
    observations,
  };
}
