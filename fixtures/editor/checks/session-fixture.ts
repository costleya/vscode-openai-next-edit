import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { EditorSnapshot, SessionObservation } from "../../../src/shared/contracts.js";
import type { ForegroundEdit } from "../../../src/lifecycle/index.js";
import { actOnDisplayedInline } from "../inline.js";
import { until } from "../until.js";
import { selectionChanged, type FixtureSetup } from "./fixture-setup.js";
import { runIntelliSenseConflict } from "./intellisense-fixture.js";
import { traceNativeInline } from "./native-inline-trace.js";

export async function runSessionFixture(setup: FixtureSetup, nativeInlineOnly = false) {
  const { workspace, product, makeContext, observations, visualCheckpoint } = setup;
  const uri = vscode.Uri.file(path.join(workspace, "fixture.ts"));
  fs.writeFileSync(uri.fsPath, "function value() {\n    \n}\n");
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document);
  const initialSelection = new vscode.Selection(1, 4, 1, 4);
  if (!editor.selection.isEqual(initialSelection)) {
    const initialChanged = selectionChanged(editor, [initialSelection]);
    editor.selection = initialSelection;
    await initialChanged;
  }
  await vscode.commands.executeCommand("workbench.action.focusWindow");
  await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
  await until(() => vscode.window.state.focused, "focused fixture window");
  let requests = 0;
  let result: ForegroundEdit | ((capture: EditorSnapshot) => ForegroundEdit) | undefined;
  const pending: Array<
    (snapshot: EditorSnapshot, signal: AbortSignal) => Promise<ForegroundEdit | undefined>
  > = [];
  let diagnostics: SessionObservation[] = [];
  const trace = traceNativeInline(setup, editor);
  let sessionCount = 0;
  const create = () => {
    const sessionNumber = ++sessionCount;
    const events: SessionObservation[] = [];
    diagnostics = events;
    trace.record("session-create", { sessionNumber });
    return product.createExtensionSession(vscode, makeContext(), {
      observeDiagnostic: (event) => {
        events.push(event);
        trace.record("diagnostic", { sessionNumber, observation: event });
      },
      request: async (snapshot, signal) => {
        requests++;
        if (pending.length) return pending.shift()!(snapshot, signal);
        const edit = typeof result === "function" ? result(snapshot) : result;
        trace.record("controlled-response", {
          sessionNumber,
          requestNumber: requests,
          snapshotVersion: snapshot.version,
          snapshotCursor: snapshot.cursor,
          edit,
        });
        return edit;
      },
    });
  };
  let session: ReturnType<typeof create> | undefined;
  try {
    session = create();
    const snapshot = session.snapshot();
    assert.ok(snapshot);
    assert.ok(Object.isFrozen(snapshot));
    assert.equal(snapshot.uri, uri.toString());
    assert.equal(snapshot.text, document.getText());
    assert.equal(snapshot.cursor, document.offsetAt(editor.selection.active));
    assert.equal(snapshot.languageId, "typescript");
    observations.push("immutable actual editor snapshot with UTF-16 offsets");

    await session.trigger("manual");
    assert.equal(requests, 1);
    assert.equal(document.getText(), snapshot.text);
    observations.push("controlled no-suggestion request through the session");

    session.dispose();
    // A second dispose must be harmless, and the replacement must handle the command once.
    session.dispose();
    session = create();
    const prior = requests;
    await trace.command("openaiNextEdit.requestSuggestion");
    assert.equal(
      requests,
      prior + 1,
      `Recreated session must handle the command exactly once; focused=${vscode.window.state.focused}; diagnostics=${JSON.stringify(diagnostics)}`,
    );
    observations.push("dispose and recreate without duplicate command registration");

    const insertion = "const doubled = 2;\n    return doubled;";
    let insertionSnapshot: EditorSnapshot | undefined;
    result = (capture) => {
      insertionSnapshot = capture;
      return {
        start: capture.cursor,
        end: capture.cursor,
        text: insertion,
      };
    };
    const firstEvent = diagnostics.length;
    trace.record("insertion-request-start");
    await session.trigger("manual");
    trace.record("insertion-request-end");
    assert.equal(requests, 3);
    const preview = insertionSnapshot;
    assert.ok(preview, "The insertion request must capture the document");
    assert.equal(preview.version, snapshot.version, "The request must capture the initial version");
    assert.equal(preview.text, snapshot.text, "The request must capture the initial source");
    const expected =
      preview.text.slice(0, preview.cursor) + insertion + preview.text.slice(preview.cursor);
    const eligibility = diagnostics
      .slice(firstEvent)
      .find((event) => event.scopeKind === "manual" && event.stage === "eligibility");
    assert.ok(eligibility, "The insertion request must have a diagnostic scope");
    await actOnDisplayedInline(
      diagnostics,
      eligibility.requestId,
      () => {
        assert.equal(
          document.version,
          preview.version,
          "Preview must preserve the document version",
        );
        assert.equal(document.getText(), preview.text, "Preview must preserve document bytes");
        return trace.command("editor.action.inlineSuggest.commit");
      },
      10000,
      () => {
        trace.record("checkpoint-start", { requestId: eligibility.requestId });
        return visualCheckpoint("inline");
      },
    );
    await until(() => document.getText() === expected, "native inline insertion");
    observations.push("actual native multiline inline acceptance");
    trace.finish({ status: "passed" });
    if (nativeInlineOnly) return requests;

    const beforeDismissal = document.getText();
    const dismissalEvents = diagnostics.length;
    await session.trigger("manual");
    const dismissal = diagnostics
      .slice(dismissalEvents)
      .find((event) => event.scopeKind === "manual" && event.stage === "eligibility");
    assert.ok(dismissal, "The dismissal request must have a diagnostic scope");
    await actOnDisplayedInline(diagnostics, dismissal.requestId, async () =>
      vscode.commands.executeCommand("editor.action.inlineSuggest.hide"),
    );
    await until(
      () =>
        diagnostics.some(
          (event) =>
            event.requestId === dismissal.requestId &&
            event.stage === "invalidation" &&
            event.reason === "stale",
        ),
      "native dismissal invalidation",
    );
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
    await vscode.commands.executeCommand("editor.action.inlineSuggest.commit");
    assert.equal(
      document.getText(),
      beforeDismissal,
      "A natively dismissed cached item must not be accepted after retrigger",
    );
    observations.push("native dismissal invalidates the cached inline item");

    const beforeEdit = session.snapshot();
    assert.ok(beforeEdit);
    const start = beforeEdit.text.indexOf("doubled");
    const predictedText =
      beforeEdit.text.slice(0, start) + "tripled" + beforeEdit.text.slice(start + 7);
    const predicted = {
      ...beforeEdit,
      text: predictedText,
      version: beforeEdit.version + 1,
      cursor: 0,
      selection: { start: 0, end: 0 },
    };
    const nextStart = predictedText.lastIndexOf("doubled");
    assert.ok(
      session.enqueue(predicted, { start: nextStart, end: nextStart + 7, text: "tripled" }),
    );
    assert.ok(
      session.publish(beforeEdit, { start, end: start + 7, text: "tripled", postApplyCursor: 0 }),
    );
    assert.equal(document.getText(), beforeEdit.text);
    observations.push("replacement preview preserves source bytes");
    await vscode.commands.executeCommand("openaiNextEdit.navigateSuggestion");
    await until(() => document.offsetAt(editor.selection.active) === start, "target navigation");
    await visualCheckpoint("replacement");
    await vscode.commands.executeCommand("openaiNextEdit.acceptSuggestion");
    await until(
      () => document.getText().includes("const tripled"),
      "versioned replacement acceptance",
    );
    await until(() => document.offsetAt(editor.selection.active) === 0, "post-apply cursor");
    observations.push("actual replacement edit acceptance");
    await vscode.commands.executeCommand("openaiNextEdit.acceptSuggestion");
    await until(() => !document.getText().includes("doubled"), "staged dependent edit acceptance");
    observations.push("snapshot-bound staged edit survives the first acceptance");

    assert.equal(session.publish(beforeEdit, { start, end: start + 7, text: "stale" }), false);
    observations.push("stale snapshot publication rejected");

    await verifyMultipleCursorGuard(session);
    await verifyDocumentChangeCancellation(session);
    session.dispose();
    await runIntelliSenseConflict({
      workspace,
      observations,
      diagnostics: () => diagnostics,
      requests: () => requests,
      createSession: () => {
        result = (capture) => ({
          start: capture.cursor,
          end: capture.cursor,
          text: "stdout = process.stdout;",
        });
        session = create();
        return session;
      },
    });
  } catch (error) {
    trace.finish({ status: "failed", error });
    fs.writeFileSync(
      path.join(workspace, "fixture-diagnostics.json"),
      JSON.stringify({ focused: vscode.window.state.focused, diagnostics }, null, 2),
    );
    throw error;
  } finally {
    session?.dispose();
  }
  return requests;

  async function verifyMultipleCursorGuard(session: ReturnType<typeof create>) {
    // The editor properties update before their selection events reach the session.
    // Drain both events before starting the request they would otherwise cancel.
    const single = editor.selection;
    const multiple = [single, new vscode.Selection(0, 0, 0, 0)];
    const multipleChanged = selectionChanged(editor, multiple);
    editor.selections = multiple;
    await multipleChanged;
    await until(() => session.snapshot()?.multilineSelection === true, "multiple-cursor guard");
    const beforeMultiple = requests;
    await session.trigger("manual");
    assert.equal(requests, beforeMultiple);
    const singleChanged = selectionChanged(editor, [single]);
    editor.selection = single;
    await singleChanged;
    await until(() => session.snapshot()?.multilineSelection === false, "single-cursor recovery");
    observations.push("multiple cursors suppress requests and recover");
  }

  async function verifyDocumentChangeCancellation(session: ReturnType<typeof create>) {
    let release: ((result: ForegroundEdit | undefined) => void) | undefined;
    let pendingSignal: AbortSignal | undefined;
    pending.push(
      (_snapshot, signal) =>
        new Promise((resolve) => {
          pendingSignal = signal;
          release = resolve;
        }),
    );
    const beforePending = session.snapshot();
    const pendingEvents = diagnostics.length;
    const inFlight = session.trigger("manual");
    await until(() => typeof release === "function", "controlled pending request");
    const pendingRequest = diagnostics
      .slice(pendingEvents)
      .find((event) => event.scopeKind === "manual" && event.stage === "eligibility");
    assert.ok(pendingRequest, "The pending request must have a diagnostic scope");
    result = undefined;
    await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), "// user edit\n"));
    await until(() => pendingSignal?.aborted === true, "user edit to cancel pending request");
    const afterUserEdit = document.getText();
    assert.ok(beforePending);
    assert.ok(release);
    release({ start: beforePending.cursor, end: beforePending.cursor, text: "STALE" });
    await inFlight;
    assert.ok(
      diagnostics.some(
        (event) =>
          event.requestId === pendingRequest.requestId &&
          event.stage === "invalidation" &&
          event.reason === "cancelled" &&
          event.cause === "document-change",
      ),
      "A real document edit must be recorded as the cancellation cause",
    );
    assert.equal(
      diagnostics.some(
        (event) =>
          event.requestId === pendingRequest.requestId && event.stage === "provider-handoff",
      ),
      false,
      "A cancelled request must not hand off its late result",
    );
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
    await vscode.commands.executeCommand("editor.action.inlineSuggest.commit");
    assert.equal(document.getText(), afterUserEdit);
    observations.push("actual user edit cancels a late request and records document-change");
  }
}
