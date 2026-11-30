import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as vscode from "vscode";
import type { createExtensionSession } from "../../src/extension.js";
import type { EditorSnapshot, SessionObservation } from "../../src/shared/contracts.js";
import type { ForegroundEdit } from "../../src/lifecycle/index.js";
import { actOnDisplayedInline } from "./inline.js";
import { until } from "./until.js";

function selectionChanged(
  editor: vscode.TextEditor,
  selections: readonly vscode.Selection[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      listener.dispose();
      reject(new Error("Timed out waiting for editor selection change"));
    }, 10000);
    const listener = vscode.window.onDidChangeTextEditorSelection((event) => {
      if (
        event.textEditor !== editor ||
        event.selections.length !== selections.length ||
        !event.selections.every((selection, index) => selection.isEqual(selections[index]!))
      )
        return;
      clearTimeout(timer);
      listener.dispose();
      resolve();
    });
  });
}

function observeInlineCallbacks(
  uri: vscode.Uri,
  callbacks: Array<{ selectedText: string | undefined }>,
): () => void {
  type RegistrationApi = {
    registerInlineCompletionItemProvider(
      selector: vscode.DocumentSelector,
      provider: vscode.InlineCompletionItemProvider,
      metadata?: { displayName: string },
    ): vscode.Disposable;
  };
  const languages = vscode.languages as unknown as RegistrationApi;
  const register = languages.registerInlineCompletionItemProvider;
  languages.registerInlineCompletionItemProvider = function (selector, provider, metadata) {
    const wrapped = Object.create(provider) as vscode.InlineCompletionItemProvider;
    wrapped.provideInlineCompletionItems = (document, position, context, token) => {
      if (document.uri.toString() === uri.toString()) {
        const selected = (
          context as typeof context & {
            selectedCompletionInfo?: { text: string };
          }
        ).selectedCompletionInfo;
        callbacks.push({ selectedText: selected?.text });
      }
      return provider.provideInlineCompletionItems(document, position, context, token);
    };
    return register.call(languages, selector, wrapped, metadata);
  };
  return () => {
    languages.registerInlineCompletionItemProvider = register;
  };
}

async function runFixture(workspace: string) {
  const observations: string[] = [];
  async function visualCheckpoint(name: string) {
    if (process.env.NEXT_EDIT_VISUAL !== "1") return;
    fs.writeFileSync(path.join(workspace, "visual-stage.json"), JSON.stringify({ name }));
    await until(
      () => fs.existsSync(path.join(workspace, `continue-${name}`)),
      `visual observation of ${name}`,
      300000,
    );
  }
  const extension = vscode.extensions.getExtension("costleya.openai-next-edit");
  assert.ok(extension, "The packaged target must be installed");
  await extension.activate();
  assert.ok(extension.isActive);
  observations.push("installed activation");
  const product = (await import(
    pathToFileURL(path.join(extension.extensionPath, extension.packageJSON.main)).href
  )) as { createExtensionSession: typeof createExtensionSession; deactivate: () => void };
  assert.equal(typeof product.createExtensionSession, "function");
  product.deactivate();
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
  const makeContext = () => {
    const state = new Map<string, unknown>();
    return {
      subscriptions: [],
      workspaceState: {
        keys: () => [...state.keys()],
        get: <T>(key: string) => state.get(key) as T | undefined,
        update: async (key: string, value: unknown) => {
          state.set(key, value);
        },
      },
    };
  };
  let diagnostics: SessionObservation[] = [];
  const create = () => {
    const events: SessionObservation[] = [];
    diagnostics = events;
    return product.createExtensionSession(vscode, makeContext(), {
      observeDiagnostic: (event) => {
        events.push(event);
      },
      request: async (snapshot, signal) => {
        requests++;
        if (pending.length) return pending.shift()!(snapshot, signal);
        return typeof result === "function" ? result(snapshot) : result;
      },
    });
  };
  let session = create();
  try {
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
    await vscode.commands.executeCommand("openaiNextEdit.requestSuggestion");
    assert.equal(
      requests,
      prior + 1,
      `Recreated session must handle the command exactly once; focused=${vscode.window.state.focused}; diagnostics=${JSON.stringify(diagnostics)}`,
    );
    observations.push("dispose and recreate without duplicate command registration");

    result = (capture) => ({
      start: capture.cursor,
      end: capture.cursor,
      text: "const doubled = 2;\n    return doubled;",
    });
    const firstEvent = diagnostics.length;
    await session.trigger("manual");
    assert.equal(requests, 3);
    assert.equal(document.getText(), snapshot.text, "Preview must preserve document bytes");
    const eligibility = diagnostics
      .slice(firstEvent)
      .find((event) => event.scopeKind === "manual" && event.stage === "eligibility");
    assert.ok(eligibility, "The insertion request must have a diagnostic scope");
    await actOnDisplayedInline(
      diagnostics,
      eligibility.requestId,
      async () => vscode.commands.executeCommand("editor.action.inlineSuggest.commit"),
      10000,
      () => visualCheckpoint("inline"),
    );
    await until(() => document.getText().includes("return doubled;"), "native inline insertion");
    observations.push("actual native multiline inline acceptance");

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

    // Exercise the installed inline provider against a real, selected IntelliSense item.
    // Closing the widget must cause VS Code to request the same cached inline candidate again.
    session.dispose();
    const conflictUri = vscode.Uri.file(path.join(workspace, "widget-conflict.ts"));
    fs.writeFileSync(conflictUri.fsPath, "function widgetConflict() {\n    \n}\n");
    const conflictDocument = await vscode.workspace.openTextDocument(conflictUri);
    const conflictEditor = await vscode.window.showTextDocument(conflictDocument);
    const conflictSelection = new vscode.Selection(1, 4, 1, 4);
    if (!conflictEditor.selection.isEqual(conflictSelection)) {
      const selectionChangedEvent = selectionChanged(conflictEditor, [conflictSelection]);
      conflictEditor.selection = conflictSelection;
      await selectionChangedEvent;
    }
    const inlineCallbacks: Array<{ selectedText: string | undefined }> = [];
    const restoreInlineRegistration = observeInlineCallbacks(conflictUri, inlineCallbacks);
    let completionRequests = 0;
    const completionRegistration = vscode.languages.registerCompletionItemProvider(
      { language: "typescript", scheme: "file" },
      {
        provideCompletionItems(_completionDocument, position) {
          if (_completionDocument.uri.toString() !== conflictUri.toString()) return [];
          completionRequests++;
          const item = new vscode.CompletionItem("other", vscode.CompletionItemKind.Variable);
          item.insertText = "other";
          item.filterText = "other";
          item.sortText = "0000";
          item.preselect = true;
          item.range = new vscode.Range(position, position);
          return [item];
        },
      },
    );
    try {
      await vscode.commands.executeCommand("editor.action.triggerSuggest");
      await until(() => completionRequests > 0, "controlled IntelliSense completion");
      result = (capture) => ({
        start: capture.cursor,
        end: capture.cursor,
        text: "stdout = process.stdout;",
      });
      session = create();
      const unchangedText = conflictDocument.getText();
      const beforeConflictRequest = requests;
      const conflictEvents = diagnostics.length;
      await session.trigger("manual");
      assert.equal(requests, beforeConflictRequest + 1);
      const conflictRequest = diagnostics
        .slice(conflictEvents)
        .find((event) => event.scopeKind === "manual" && event.stage === "eligibility");
      assert.ok(conflictRequest, "The widget-conflict request must have a diagnostic scope");
      await until(
        () => inlineCallbacks.some((callback) => callback.selectedText === "other"),
        "native inline callback with selected IntelliSense item other",
      );
      assert.equal(
        conflictDocument.getText(),
        unchangedText,
        "The candidate must remain hidden while IntelliSense selects other",
      );
      assert.equal(
        await vscode.commands.executeCommand("openaiNextEdit.acceptSuggestion"),
        false,
        "Direct acceptance must be a no-op while a selected IntelliSense item conflicts",
      );
      assert.equal(conflictDocument.getText(), unchangedText);

      const callbacksBeforeClose = inlineCallbacks.length;
      const diagnosticsBeforeClose = diagnostics.length;
      await vscode.commands.executeCommand("hideSuggestWidget");
      await until(
        () =>
          inlineCallbacks
            .slice(callbacksBeforeClose)
            .some((callback) => callback.selectedText === undefined),
        "native inline re-query after closing IntelliSense",
      );
      await until(
        () =>
          diagnostics
            .slice(diagnosticsBeforeClose)
            .some(
              (event) =>
                event.requestId === conflictRequest.requestId && event.stage === "displayed",
            ),
        "native inline display after closing IntelliSense",
      );
      assert.equal(
        requests,
        beforeConflictRequest + 1,
        "Closing the widget must reuse the candidate",
      );
      assert.equal(conflictDocument.getText(), unchangedText);
      await vscode.commands.executeCommand("editor.action.inlineSuggest.commit");
      await until(
        () => conflictDocument.getText().includes("stdout = process.stdout;"),
        "cached inline candidate acceptance after closing IntelliSense",
      );
      observations.push(
        "selected IntelliSense conflict hides inline candidate; closing the widget reuses and accepts it",
      );
    } finally {
      completionRegistration.dispose();
      restoreInlineRegistration();
    }
  } catch (error) {
    fs.writeFileSync(
      path.join(workspace, "fixture-diagnostics.json"),
      JSON.stringify({ focused: vscode.window.state.focused, diagnostics }, null, 2),
    );
    throw error;
  } finally {
    session.dispose();
  }
  return {
    status: "passed",
    editor: vscode.version,
    extensionId: extension.id,
    extensionVersion: extension.packageJSON.version,
    requests,
    observations,
  };
}

export async function run(): Promise<void> {
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(workspace, "Installed checks require a disposable fixture workspace");
  assert.equal(
    fs.readFileSync(path.join(workspace, ".next-edit-fixture"), "utf8"),
    "controlled-editor-fixture-v1",
    "Installed checks require a prepared disposable fixture workspace",
  );
  assert.equal(
    vscode.workspace.getConfiguration("nextEditEditorFixture").inspect("disposableProfile")
      ?.globalValue,
    true,
    "Installed checks require an opted-in disposable profile",
  );
  assert.equal(
    vscode.workspace.getConfiguration("openaiNextEdit").get("anticipation", false),
    false,
    "Installed checks require anticipation to be disabled",
  );
  const previousEnvironmentKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fixture-only-no-network";
  let receipt;
  try {
    receipt = await runFixture(workspace);
  } catch (error) {
    fs.writeFileSync(
      path.join(workspace, "receipt.json"),
      JSON.stringify(
        { status: "failed", error: error instanceof Error ? error.stack : String(error) },
        null,
        2,
      ),
    );
    throw error;
  } finally {
    if (process.env.OPENAI_API_KEY === "fixture-only-no-network") {
      if (previousEnvironmentKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previousEnvironmentKey;
    }
  }
  fs.writeFileSync(path.join(workspace, "receipt.json"), JSON.stringify(receipt, null, 2));
}
