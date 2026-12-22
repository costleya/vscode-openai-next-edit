import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { SessionObservation } from "../../../src/shared/contracts.js";
import { actOnDisplayedInline } from "../inline.js";
import { until } from "../until.js";
import { selectionChanged, type FixtureSetup } from "./fixture-setup.js";

type CompletionPayload = {
  input: string;
  instructions: string;
  text?: { format?: { name?: string; type?: string } };
};

function assertSpanRequest(
  payload: CompletionPayload,
  expected: { prefix: string; before: string; after: string; suffix: string },
) {
  assert.equal(payload.text?.format, undefined, "FIM must request raw text");
  assert.ok(payload.instructions.includes("<|no_completion|>"));
  const { prefix, before, after, suffix } = JSON.parse(payload.input);
  assert.deepEqual({ prefix, before, after, suffix }, expected);
}

async function moveCaret(editor: vscode.TextEditor, position: vscode.Position) {
  const selection = new vscode.Selection(position, position);
  if (editor.selection.isEqual(selection)) return;
  const changed = selectionChanged(editor, [selection]);
  editor.selection = selection;
  await changed;
}

export async function runFimFixture(
  { workspace, product, makeContext, observations, extension, visualCheckpoint }: FixtureSetup,
  priorRequests = 0,
) {
  // Force the provider's HTTP fallback and return controlled responses without network access.
  const previousSocket = globalThis.WebSocket;
  const previousFetch = globalThis.fetch;
  const config = vscode.workspace.getConfiguration("openaiNextEdit");
  const previousShortlist = config.inspect<boolean>("intelliSenseShortlist")?.globalValue;
  const payloads: CompletionPayload[] = [];
  const syntaxBefore = "const value = Number();";
  const syntaxAfter = "const value = Number(42);";
  const bodyBefore = "function sayHello() {\n    \n}\n";
  const bodyTyped = "function sayHello() {\n    co\n}\n";
  const bodyAfter = 'function sayHello() {\n    console.log("Hello!");\n}\n';
  const bodySpan = {
    prefix: "",
    before: "function sayHello() {\n    ",
    after: "\n}",
    suffix: "\n",
  };
  const guardSpan = {
    prefix: "try {} catch (error) {\n  console.error(messageOf(error));\n",
    before: "  if(messageOf(error)) {\n    ",
    after: "\n  }\n  process.exitCode = 1;",
    suffix: "\n}\n",
  };
  const repeatedGuard = "if (messageOf(error)) {\n      process.exitCode = 1;\n    }";
  const guardInsertion = "console.debug(error);";
  const deadlineLine = 'deadline = "Friday"';
  let bodyRequestStart: number | undefined;
  let guardRequestStart: number | undefined;
  let deadlineRequestStart: number | undefined;
  let releaseBodyResponse: (() => void) | undefined;
  try {
    // The disposable profile should exercise FIM without a second shortlist-model request.
    await config.update("intelliSenseShortlist", false, vscode.ConfigurationTarget.Global);
    globalThis.WebSocket = class {
      constructor() {
        throw new Error("Controlled fixture disables sockets");
      }
    } as unknown as typeof WebSocket;
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== "https://api.openai.com/v1/responses") return previousFetch(input, init);
      const requestIndex = payloads.length;
      const payload: CompletionPayload = JSON.parse(String(init?.body));
      payloads.push(payload);
      let text = "<|no_completion|>";
      if (requestIndex === 0) text = "const value = Number(42 + * 2);";
      if (requestIndex === 1) text = syntaxAfter;
      if (deadlineRequestStart !== undefined) {
        if (requestIndex === deadlineRequestStart) text = deadlineLine.slice(1);
        if (requestIndex === deadlineRequestStart + 1) text = deadlineLine;
      }
      if (guardRequestStart !== undefined) {
        if (requestIndex === guardRequestStart)
          text = guardSpan.before + repeatedGuard + guardSpan.after;
        if (requestIndex === guardRequestStart + 1)
          text = guardSpan.before + guardInsertion + guardSpan.after;
      }
      if (requestIndex === bodyRequestStart) {
        await new Promise<void>((resolve) => {
          releaseBodyResponse = resolve;
        });
        text = bodySpan.before + 'console.log("Hello!");' + bodySpan.after;
      }
      if (payload.text?.format) text = '{"edit":null}';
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
    fs.writeFileSync(fimUri.fsPath, syntaxBefore);
    const fimDocument = await vscode.workspace.openTextDocument(fimUri);
    const fimEditor = await vscode.window.showTextDocument(fimDocument);
    await vscode.commands.executeCommand("workbench.action.focusWindow");
    await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
    await until(() => vscode.window.state.focused, "focused fixture window");
    await moveCaret(fimEditor, fimDocument.positionAt(syntaxBefore.indexOf(")")));
    const fimDiagnostics: SessionObservation[] = [];
    const fimSession = product.createExtensionSession(vscode, makeContext(), {
      observeDiagnostic: (event) => {
        fimDiagnostics.push(event);
      },
    });
    try {
      await fimSession.trigger("automatic");
      assert.equal(
        payloads.length,
        1,
        `FIM diagnostics: ${JSON.stringify(fimDiagnostics)}; focused=${vscode.window.state.focused}`,
      );
      const syntaxSpan = { prefix: "", before: "const value = Number(", after: ");", suffix: "" };
      assertSpanRequest(payloads[0]!, syntaxSpan);
      await vscode.commands.executeCommand("openaiNextEdit.acceptSuggestion");
      assert.equal(fimDocument.getText(), syntaxBefore, "Invalid syntax must not be accepted");
      await fimSession.trigger("automatic");
      assert.equal(payloads.length, 2);
      assertSpanRequest(payloads[1]!, syntaxSpan);
      const validRequest = fimDiagnostics
        .filter((event) => event.scopeKind === "automatic" && event.stage === "eligibility")
        .at(-1);
      assert.ok(validRequest, "The valid request must have a diagnostic scope");
      assert.equal(fimDocument.getText(), syntaxBefore, "Preview must preserve document bytes");
      await actOnDisplayedInline(fimDiagnostics, validRequest.requestId, async () =>
        vscode.commands.executeCommand("editor.action.inlineSuggest.commit"),
      );
      await until(() => fimDocument.getText() === syntaxAfter, "native valid insertion");
      observations.push(
        "automatic FIM rejects invalid syntax and natively accepts a valid insertion before preserved punctuation",
      );
      fimSession.dispose();
      const bodyUri = vscode.Uri.file(path.join(workspace, "say-hello.ts"));
      fs.writeFileSync(bodyUri.fsPath, bodyBefore);
      const bodyDocument = await vscode.workspace.openTextDocument(bodyUri);
      const bodyEditor = await vscode.window.showTextDocument(bodyDocument);
      await moveCaret(bodyEditor, new vscode.Position(0, 0));
      const bodyDiagnostics: SessionObservation[] = [];
      const bodySession = product.createExtensionSession(vscode, makeContext(), {
        observeDiagnostic: (event) => {
          bodyDiagnostics.push(event);
        },
      });
      try {
        bodyRequestStart = payloads.length;
        await moveCaret(bodyEditor, new vscode.Position(1, 4));
        await until(() => releaseBodyResponse !== undefined, "pending automatic body request");
        assert.equal(payloads.length, bodyRequestStart + 1);
        assertSpanRequest(payloads[bodyRequestStart]!, bodySpan);
        const bodyRequest = bodyDiagnostics.find(
          (event) => event.scopeKind === "automatic" && event.stage === "eligibility",
        );
        assert.ok(bodyRequest, "The body request must have an automatic diagnostic scope");
        assert.equal(bodyDocument.getText(), bodyBefore);
        await vscode.commands.executeCommand("type", { text: "co" });
        await until(
          () =>
            bodyDocument.getText() === bodyTyped &&
            bodyEditor.selection.active.isEqual(new vscode.Position(1, 6)),
          "matching typing while the completion is pending",
        );
        const release = releaseBodyResponse!;
        releaseBodyResponse = undefined;
        release();
        const pendingOutcome = () =>
          bodyDiagnostics.find(
            (event) =>
              event.requestId === bodyRequest.requestId &&
              (event.stage === "reuse" || event.stage === "invalidation"),
          );
        await until(
          () => pendingOutcome() !== undefined,
          "reuse or invalidation of the pending body completion",
        );
        const outcome = pendingOutcome();
        assert.deepEqual(
          { stage: outcome?.stage, reason: outcome?.reason },
          { stage: "reuse", reason: "reused" },
          "The typed prefix must retain the original completion request",
        );
        assert.equal(bodyDocument.getText(), bodyTyped, "Preview must preserve typed bytes");
        assert.equal(payloads.length, bodyRequestStart + 1, "Reuse must use the pending response");
        await actOnDisplayedInline(bodyDiagnostics, bodyRequest.requestId, async () =>
          vscode.commands.executeCommand("editor.action.inlineSuggest.commit"),
        );
        await until(() => bodyDocument.getText() === bodyAfter, "native function body acceptance");
        observations.push(
          "matching typing during automatic FIM preserves the in-flight response, and native acceptance applies its remainder",
        );
      } catch (error) {
        fs.writeFileSync(
          path.join(workspace, "body-diagnostics.json"),
          JSON.stringify(
            {
              fimRequests: payloads.length,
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

    const completeUri = vscode.Uri.file(path.join(workspace, "complete-fixture.ts"));
    fs.writeFileSync(completeUri.fsPath, syntaxAfter);
    const completeDocument = await vscode.workspace.openTextDocument(completeUri);
    const completeEditor = await vscode.window.showTextDocument(completeDocument);
    await moveCaret(completeEditor, completeDocument.positionAt(syntaxAfter.indexOf(")")));
    const completeSession = product.createExtensionSession(vscode, makeContext());
    try {
      const prior = payloads.length;
      await completeSession.trigger("automatic");
      assert.equal(payloads.length, prior + 1);
      assert.equal(payloads[prior]!.text?.format?.name, "next_edit");
      assert.equal(payloads[prior]!.text?.format?.type, "json_schema");
      assert.equal(completeDocument.getText(), syntaxAfter);
      observations.push("automatic next-edit with no current history uses the cursor-edit schema");
    } finally {
      completeSession.dispose();
    }

    const guardUri = vscode.Uri.file(path.join(workspace, "catch-guard-fixture.ts"));
    const guardStart = guardSpan.prefix + guardSpan.before;
    const guardEnd = guardSpan.after + guardSpan.suffix;
    const originalGuard = guardStart + guardEnd;
    fs.writeFileSync(guardUri.fsPath, originalGuard);
    const guardDocument = await vscode.workspace.openTextDocument(guardUri);
    const guardEditor = await vscode.window.showTextDocument(guardDocument);
    await moveCaret(guardEditor, guardDocument.positionAt(guardStart.length));
    const guardDiagnostics: SessionObservation[] = [];
    const guardSession = product.createExtensionSession(vscode, makeContext(), {
      observeDiagnostic: (event) => {
        guardDiagnostics.push(event);
      },
    });
    try {
      guardRequestStart = payloads.length;
      const originalVersion = guardDocument.version;
      await guardSession.trigger("automatic");
      assert.equal(payloads.length, guardRequestStart + 1);
      assertSpanRequest(payloads[guardRequestStart]!, guardSpan);
      assert.ok(
        guardDiagnostics.some(
          (event) => event.stage === "validation" && event.reason === "invalid-response",
        ),
        "The span-framed duplicate guard must be rejected",
      );
      assert.equal(guardDocument.getText(), originalGuard);
      assert.equal(guardDocument.version, originalVersion);

      const beforeRetry = guardDiagnostics.length;
      await guardSession.trigger("automatic");
      assert.equal(payloads.length, guardRequestStart + 2);
      assertSpanRequest(payloads[guardRequestStart + 1]!, guardSpan);
      const retry = guardDiagnostics
        .slice(beforeRetry)
        .find((event) => event.scopeKind === "automatic" && event.stage === "eligibility");
      assert.ok(retry, "The corrected body response must have an automatic diagnostic scope");
      await actOnDisplayedInline(guardDiagnostics, retry.requestId, async () =>
        vscode.commands.executeCommand("editor.action.inlineSuggest.commit"),
      );
      await until(
        () => guardDocument.getText() === guardStart + guardInsertion + guardEnd,
        "native body acceptance preserves the enclosing guard and following statement",
      );
      assert.equal(guardDocument.version, originalVersion + 1);
      observations.push(
        "blank-line FIM rejects a well-framed repeated guard and natively accepts only the useful body",
      );
    } finally {
      guardSession.dispose();
    }

    const deadlineUri = vscode.Uri.file(path.join(workspace, "deadline-fixture.py"));
    const deadlineContext = { prefix: "# Shipment schedule\n", suffix: "\n# Confirm timezone\n" };
    const { prefix, suffix } = deadlineContext;
    fs.writeFileSync(deadlineUri.fsPath, prefix + suffix);
    const deadlineDocument = await vscode.workspace.openTextDocument(deadlineUri);
    assert.equal(deadlineDocument.languageId, "python");
    const deadlineEditor = await vscode.window.showTextDocument(deadlineDocument);
    await moveCaret(deadlineEditor, new vscode.Position(1, 0));
    const deadlineDiagnostics: SessionObservation[] = [];
    const deadlineSession = product.createExtensionSession(vscode, makeContext(), {
      observeDiagnostic: (event) => {
        deadlineDiagnostics.push(event);
      },
    });
    try {
      deadlineRequestStart = payloads.length;
      const typedSpan = "dead";
      const typedDocument = prefix + typedSpan + suffix;
      const expectedSpan = { ...deadlineContext, before: typedSpan, after: "" };
      await vscode.commands.executeCommand("type", { text: typedSpan });
      await until(
        () =>
          deadlineDiagnostics.some(
            (event) =>
              event.scopeKind === "automatic" &&
              event.stage === "validation" &&
              event.reason === "invalid-response",
          ),
        "automatic Python completion rejects a reply missing part of the before anchor",
      );
      assert.equal(payloads.length, deadlineRequestStart + 1);
      assertSpanRequest(payloads[deadlineRequestStart]!, expectedSpan);
      assert.equal(deadlineDocument.getText(), typedDocument);
      const typedVersion = deadlineDocument.version;
      const beforeRetry = deadlineDiagnostics.length;
      await deadlineSession.trigger("automatic");
      assert.equal(payloads.length, deadlineRequestStart + 2);
      assertSpanRequest(payloads[deadlineRequestStart + 1]!, expectedSpan);
      const retry = deadlineDiagnostics
        .slice(beforeRetry)
        .find((event) => event.scopeKind === "automatic" && event.stage === "eligibility");
      assert.ok(retry, "The corrected Python response must have an automatic diagnostic scope");
      await actOnDisplayedInline(
        deadlineDiagnostics,
        retry.requestId,
        async () => vscode.commands.executeCommand("editor.action.inlineSuggest.commit"),
        10000,
        async () => {
          assert.equal(deadlineDocument.getText(), typedDocument);
          assert.equal(deadlineDocument.version, typedVersion);
          await visualCheckpoint("fim-deadline");
        },
      );
      await until(
        () => deadlineDocument.getText() === prefix + deadlineLine + suffix,
        "native Python completion preserves the typed prefix and adjacent lines",
      );
      assert.equal(deadlineDocument.version, typedVersion + 1);
      observations.push(
        "automatic Python FIM rejects a truncated anchor and accepts the corrected deadline exactly once",
      );
    } finally {
      deadlineSession.dispose();
    }
  } finally {
    releaseBodyResponse?.();
    globalThis.WebSocket = previousSocket;
    globalThis.fetch = previousFetch;
    await config.update(
      "intelliSenseShortlist",
      previousShortlist,
      vscode.ConfigurationTarget.Global,
    );
  }
  return {
    status: "passed",
    editor: vscode.version,
    extensionId: extension.id,
    extensionVersion: extension.packageJSON.version,
    requests: priorRequests + payloads.length,
    observations,
  };
}
