import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { SessionObservation } from "../../../src/shared/contracts.js";
import type { FixtureSetup } from "./fixture-setup.js";
import { selectionChanged } from "./fixture-setup.js";
import { until } from "../until.js";

type InlineCallback = {
  selectedText: string | undefined;
  afterHandoff: boolean;
  token: vscode.CancellationToken;
};

function observeInlineCallbacks(
  uri: vscode.Uri,
  callbacks: InlineCallback[],
  hasHandoff: () => boolean,
) {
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
        const selected = (context as typeof context & { selectedCompletionInfo?: { text: string } })
          .selectedCompletionInfo;
        callbacks.push({ selectedText: selected?.text, afterHandoff: hasHandoff(), token });
      }
      return provider.provideInlineCompletionItems(document, position, context, token);
    };
    return register.call(languages, selector, wrapped, metadata);
  };
  return () => {
    languages.registerInlineCompletionItemProvider = register;
  };
}

type ConflictFixture = {
  workspace: string;
  observations: string[];
  diagnostics: () => SessionObservation[];
  requests: () => number;
  createSession: () => ReturnType<FixtureSetup["product"]["createExtensionSession"]>;
};

// Closing IntelliSense must cause VS Code to request the cached inline candidate again.
export async function runIntelliSenseConflict({
  workspace,
  observations,
  diagnostics,
  requests,
  createSession,
}: ConflictFixture) {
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
  const inlineCallbacks: InlineCallback[] = [];
  const restoreInlineRegistration = observeInlineCallbacks(conflictUri, inlineCallbacks, () =>
    diagnostics().some((event) => event.stage === "provider-handoff"),
  );
  try {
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
      const session = createSession();
      // Prior callbacks do not prove this candidate was checked against the selection.
      inlineCallbacks.length = 0;
      const unchangedText = conflictDocument.getText();
      const beforeConflictRequest = requests();
      const conflictEvents = diagnostics().length;
      await session.trigger("manual");
      assert.equal(requests(), beforeConflictRequest + 1);
      const conflictRequest = diagnostics()
        .slice(conflictEvents)
        .find((event) => event.scopeKind === "manual" && event.stage === "eligibility");
      assert.ok(conflictRequest, "The widget-conflict request must have a diagnostic scope");
      await until(
        () =>
          inlineCallbacks.some(
            (callback) =>
              callback.selectedText === "other" &&
              callback.afterHandoff &&
              !callback.token.isCancellationRequested,
          ),
        `native inline callback after handoff with selected IntelliSense item other: ${JSON.stringify(inlineCallbacks)}`,
      );
      assert.equal(
        conflictDocument.getText(),
        unchangedText,
        "The candidate must remain hidden while IntelliSense selects other",
      );
      assert.equal(
        await vscode.commands.executeCommand("openaiNextEdit.acceptSuggestion"),
        false,
        `Direct acceptance must be a no-op while a selected IntelliSense item conflicts; callbacks=${JSON.stringify(inlineCallbacks.map(({ selectedText, afterHandoff, token }) => ({ selectedText, afterHandoff, cancelled: token.isCancellationRequested })))}`,
      );
      assert.equal(conflictDocument.getText(), unchangedText);

      const callbacksBeforeClose = inlineCallbacks.length;
      const diagnosticsBeforeClose = diagnostics().length;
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
          diagnostics()
            .slice(diagnosticsBeforeClose)
            .some(
              (event) =>
                event.requestId === conflictRequest.requestId && event.stage === "displayed",
            ),
        "native inline display after closing IntelliSense",
      );
      assert.equal(
        requests(),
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
    }
  } finally {
    restoreInlineRegistration();
  }
}
