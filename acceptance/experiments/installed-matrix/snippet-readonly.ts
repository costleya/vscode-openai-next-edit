import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

export const snippetReadonlyScenarios = [
  "baseline",
  "readonlyVirtual",
  "readonlyFile",
  "diffOriginal",
  "readonlyDiff",
] as const;

export type SnippetReadonlyScenario = (typeof snippetReadonlyScenarios)[number];

type SnippetReadonlyHost = {
  allow(uri: vscode.Uri): void;
  track(document: vscode.TextDocument): void;
  disposables: vscode.Disposable[];
};

type BooleanSetting = { value: boolean | null; default: boolean | null };

export function createSnippetReadonly(
  api: typeof vscode,
  host: SnippetReadonlyHost,
): {
  prepare(name: SnippetReadonlyScenario, directory: string, text: string): Promise<void>;
  insertSnippet(editor: vscode.TextEditor): Promise<boolean>;
  checkpointSettings(): {
    readonlyFromPermissions: BooleanSetting;
    diffRenderSideBySide: BooleanSetting;
  };
} {
  let virtualText = "";
  let virtualRegistered = false;

  function registerVirtualProvider(): void {
    if (virtualRegistered) return;

    const changes = new api.EventEmitter<vscode.FileChangeEvent[]>();
    const provider: vscode.FileSystemProvider = {
      onDidChangeFile: changes.event,
      stat: () => ({
        type: api.FileType.File,
        ctime: 0,
        mtime: 0,
        size: Buffer.byteLength(virtualText),
      }),
      readFile: () => Buffer.from(virtualText),
      readDirectory: () => [],
      watch: () => new api.Disposable(() => {}),
      createDirectory: () => {
        throw api.FileSystemError.NoPermissions();
      },
      writeFile: () => {
        throw api.FileSystemError.NoPermissions();
      },
      delete: () => {
        throw api.FileSystemError.NoPermissions();
      },
      rename: () => {
        throw api.FileSystemError.NoPermissions();
      },
    };

    try {
      const registration = api.workspace.registerFileSystemProvider(
        "next-edit-experiment",
        provider,
        {
          isReadonly: true,
        },
      );
      host.disposables.push(registration, changes);
      virtualRegistered = true;
    } catch (error) {
      changes.dispose();
      throw error;
    }
  }

  async function openAndTrack(uri: vscode.Uri): Promise<vscode.TextDocument> {
    host.allow(uri);
    const document = await api.workspace.openTextDocument(uri);
    host.track(document);
    return document;
  }

  async function openFile(
    directory: string,
    name: string,
    text: string,
    readonly = false,
  ): Promise<{ uri: vscode.Uri; document: vscode.TextDocument }> {
    const uri = api.Uri.file(path.join(directory, name));
    fs.writeFileSync(uri.fsPath, text);
    if (readonly) fs.chmodSync(uri.fsPath, 0o444);
    return { uri, document: await openAndTrack(uri) };
  }

  async function showWithCaret(document: vscode.TextDocument): Promise<void> {
    const editor = await api.window.showTextDocument(document);
    editor.selection = new api.Selection(1, 4, 1, 4);
  }

  function booleanSetting(section: string, key: string): BooleanSetting {
    const config = api.workspace.getConfiguration(section);
    const value = config.get<unknown>(key);
    const defaultValue = config.inspect<unknown>(key)?.defaultValue;
    return {
      value: typeof value === "boolean" ? value : null,
      default: typeof defaultValue === "boolean" ? defaultValue : null,
    };
  }

  async function prepare(
    name: SnippetReadonlyScenario,
    directory: string,
    text: string,
  ): Promise<void> {
    switch (name) {
      case "baseline": {
        const { document } = await openFile(directory, "experiment-baseline.txt", text);
        await showWithCaret(document);
        return;
      }
      case "readonlyVirtual": {
        virtualText = text;
        registerVirtualProvider();
        const uri = api.Uri.parse("next-edit-experiment:/synthetic.txt");
        const document = await openAndTrack(uri);
        await showWithCaret(document);
        return;
      }
      case "readonlyFile": {
        const { document } = await openFile(directory, "experiment-readonly-file.txt", text, true);
        await showWithCaret(document);
        return;
      }
      case "diffOriginal": {
        const original = await openFile(directory, "experiment-diff-original.txt", text);
        const modified = await openFile(
          directory,
          "experiment-diff-modified.txt",
          text.replace("example", "modified"),
        );
        await api.commands.executeCommand(
          "vscode.diff",
          original.uri,
          modified.uri,
          "Synthetic diff",
        );
        return;
      }
      case "readonlyDiff": {
        virtualText = text;
        registerVirtualProvider();
        const originalUri = api.Uri.parse("next-edit-experiment:/synthetic.txt");
        const original = await openAndTrack(originalUri);
        const modified = await openFile(
          directory,
          "experiment-readonly-diff-modified.txt",
          text.replace("example", "modified"),
        );
        await api.commands.executeCommand(
          "vscode.diff",
          original.uri,
          modified.uri,
          "Synthetic readonly original diff",
        );
        return;
      }
    }
  }

  return {
    prepare,
    insertSnippet: async (editor) => {
      return await editor.insertSnippet(new api.SnippetString("${1:first} + ${2:second}$0"));
    },
    checkpointSettings: () => ({
      readonlyFromPermissions: booleanSetting("files", "readonlyFromPermissions"),
      diffRenderSideBySide: booleanSetting("diffEditor", "renderSideBySide"),
    }),
  };
}
