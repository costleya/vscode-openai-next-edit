import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as vscode from "vscode";
import type { createExtensionSession } from "../../../src/extension.js";
import { until } from "../until.js";

export function selectionChanged(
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

export type FixtureSetup = {
  workspace: string;
  product: { createExtensionSession: typeof createExtensionSession };
  makeContext: ReturnType<typeof contextFactory>;
  observations: string[];
  visualCheckpoint: (name: string) => Promise<void>;
  extension: vscode.Extension<unknown>;
};

export async function withFixtureSetup<T>(
  workspace: string,
  run: (setup: FixtureSetup) => Promise<T>,
): Promise<T> {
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
  const makeContext = contextFactory();
  return run({ workspace, product, makeContext, observations, visualCheckpoint, extension });
}

function contextFactory() {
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
  return makeContext;
}
