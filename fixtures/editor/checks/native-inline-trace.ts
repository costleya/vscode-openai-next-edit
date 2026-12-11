import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { FixtureSetup } from "./fixture-setup.js";

export const nativeInlineArtifact = "native-inline-acceptance.json";

export function traceNativeInline(
  { workspace, extension }: FixtureSetup,
  editor: vscode.TextEditor,
) {
  const document = editor.document;
  const entries: unknown[] = [];
  let finished = false;
  const state = () => ({
    version: document.version,
    cursor: document.offsetAt(editor.selection.active),
    anchor: document.offsetAt(editor.selection.anchor),
    selectionCount: editor.selections.length,
    active: vscode.window.activeTextEditor === editor,
    focused: vscode.window.state.focused,
  });
  function record(event: string, details?: Record<string, unknown>) {
    if (finished) return;
    entries.push({ event, atMs: performance.now(), ...state(), ...details });
  }

  let previousVersion = document.version;
  const listeners = [
    vscode.workspace.onDidChangeTextDocument((event) => {
      const isTarget = event.document === document;
      const notification = {
        isTarget,
        scheme: event.document.uri.scheme,
        changedVersion: event.document.version,
        reason: event.reason,
        changeCount: event.contentChanges.length,
      };
      if (!isTarget) {
        record("document-change", {
          ...notification,
          changes: event.contentChanges.map(({ rangeLength, text }) => ({
            rangeLength,
            textLength: text.length,
          })),
        });
        return;
      }
      record("document-change", {
        ...notification,
        previousVersion,
        changes: event.contentChanges.map(({ range, rangeOffset, rangeLength, text }) => ({
          range: { start: range.start, end: range.end },
          rangeOffset,
          rangeLength,
          text,
        })),
      });
      previousVersion = document.version;
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.textEditor === editor) record("selection-change", { kind: event.kind });
    }),
    vscode.window.onDidChangeActiveTextEditor(() => record("active-editor-change")),
    vscode.window.onDidChangeWindowState(() => record("window-state-change")),
  ];

  async function command(name: string) {
    record("command-start", { command: name });
    try {
      await vscode.commands.executeCommand(name);
    } finally {
      record("command-end", { command: name });
    }
  }

  function finish(outcome: { status: "passed" } | { status: "failed"; error: unknown }) {
    if (finished) return;
    record("finish");
    finished = true;
    for (const listener of listeners) listener.dispose();
    const error = outcome.status === "failed" ? outcome.error : undefined;
    fs.writeFileSync(
      path.join(workspace, nativeInlineArtifact),
      JSON.stringify(
        {
          status: outcome.status,
          editor: vscode.version,
          extensionId: extension.id,
          extensionVersion: extension.packageJSON.version,
          error:
            error instanceof Error ? error.stack : error === undefined ? undefined : String(error),
          entries,
        },
        null,
        2,
      ),
    );
  }

  record("start");
  return { record, command, finish };
}
