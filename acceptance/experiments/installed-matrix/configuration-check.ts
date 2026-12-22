import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import editorScenarios from "./editor-scenarios.json";
import transportFixtures from "./transport-fixtures.json";
import { modelForRoute } from "../../../src/provider";

type Disposable = { dispose(): void };
type Position = { line: number; character: number };
type TextDocument = {
  uri: FixtureUri;
  version: number;
  getText(): string;
  offsetAt(position: Position): number;
  positionAt(offset: number): Position;
  isDirty: boolean;
};
type FixtureUri = {
  scheme: string;
  fsPath: string;
  toString(): string;
};
type Command = (...args: unknown[]) => Promise<unknown>;
type FixtureExports = {
  activate(context: { subscriptions: Disposable[]; workspaceState: unknown }): void;
  deactivate(): void;
};
type FakeFileSystemProvider = { readFile(uri: FixtureUri): Uint8Array };
type ScenarioReceipt = {
  scenario: string;
  time: number;
  documents: {
    basename: string;
    buffer: { text?: string } | null;
    saved: { text?: string } | null;
    writableFileSystem?: boolean | null;
  }[];
  document: {
    text?: string;
    saved: { text?: string } | null;
    writableFileSystem?: boolean | null;
  } | null;
  snapshot: {
    text?: string;
    readOnly?: boolean;
    snippetActive?: boolean;
  } | null;
  events: { type: string }[];
  settings?: {
    readonlyFromPermissions: { value: boolean | null; default: boolean | null };
    diffRenderSideBySide: { value: boolean | null; default: boolean | null };
  };
};

class FixtureEventEmitter<T> {
  private readonly listeners = new Set<(event: T) => void>();
  readonly event = (listener: (event: T) => void): Disposable => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };

  fire(event: T): void {
    for (const listener of this.listeners) listener(event);
  }

  dispose(): void {
    this.listeners.clear();
  }
}
type EditorRequestSnapshot = { uri: string; text: string; cursor: number };
type EditorRequestResult = { start: number; end: number; text: string } | undefined;
type ControlledEditorRequest = (
  snapshot: EditorRequestSnapshot,
  signal: AbortSignal,
) => Promise<EditorRequestResult>;

const makeDisposable = (): Disposable => ({ dispose() {} });
const makeDocument = (uri: FixtureUri, text: string): TextDocument => ({
  uri,
  version: 1,
  getText: () => text,
  offsetAt: ({ line, character }) => {
    const lines = text.split("\n");
    return lines.slice(0, line).reduce((length, item) => length + item.length + 1, 0) + character;
  },
  positionAt: (offset) => {
    const before = text.slice(0, offset).split("\n");
    return { line: before.length - 1, character: before.at(-1)!.length };
  },
  isDirty: false,
});

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-config-check-"));
  const marker = path.join(root, ".next-edit-fixture");
  fs.writeFileSync(marker, "controlled-editor-fixture-v1");
  const commands = new Map<string, Command>();
  const stored = new Map<string, unknown>();
  const updates: { key: string; value: unknown }[] = [];
  const messages: string[] = [];
  let globalValue: unknown;
  let overridden: unknown;
  let choice: string | undefined;
  let quickPickCalls = 0;
  let productActive = false;
  let editorRequest: ControlledEditorRequest | undefined;
  let activeTextEditor:
    | {
        document: TextDocument;
        selection: unknown;
        revealRange(): void;
        insertSnippet(snippet: unknown): Promise<boolean>;
      }
    | undefined;
  const fileSystemProviders = new Map<
    string,
    { provider: FakeFileSystemProvider; isReadonly: boolean }
  >();
  const noOpListener = (_listener: (event: never) => void): Disposable => makeDisposable();
  const uriFor = (file: string): FixtureUri => ({
    scheme: "file",
    fsPath: file,
    toString: () => pathToFileURL(file).toString(),
  });
  const parseUri = (value: string): FixtureUri => {
    const parsed = new URL(value);
    const scheme = parsed.protocol.slice(0, -1);
    if (scheme === "file") return uriFor(fileURLToPath(parsed));
    return {
      scheme,
      fsPath: decodeURIComponent(parsed.pathname),
      toString: () => value,
    };
  };
  const configuration = (section: string) => {
    const snapshot = overridden ?? globalValue;
    return {
      inspect: (key: string) => {
        if (section === "nextEditInstalledMatrix" && key === "disposableProfile")
          return { globalValue: true };
        if (section === "files" && key === "readonlyFromPermissions") return { defaultValue: true };
        if (section === "diffEditor" && key === "renderSideBySide") return { defaultValue: true };
        return { globalValue };
      },
      get: <T>(key: string, fallback?: T): T => {
        if (section === "files" && key === "readonlyFromPermissions") return true as T;
        if (section === "diffEditor" && key === "renderSideBySide") return true as T;
        if (snapshot !== undefined) return snapshot as T;
        return (key === "exclusions" ? [] : fallback) as T;
      },
      update: async (key: string, value: unknown, target: number) => {
        assert.equal(target, 1);
        updates.push({ key, value });
        globalValue = value;
      },
    };
  };
  const documentByPath = new Map<string, TextDocument>();
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    FileType: { File: 1 },
    FileSystemError: { NoPermissions: () => new Error("Read-only fixture file system") },
    TextEditorRevealType: { InCenter: 0 },
    Uri: { file: uriFor, parse: parseUri },
    EventEmitter: FixtureEventEmitter,
    Disposable: class {
      constructor(private readonly onDispose: () => void = () => {}) {}
      dispose() {
        this.onDispose();
      }
    },
    Position: class {
      constructor(
        readonly line: number,
        readonly character: number,
      ) {}
    },
    Selection: class {
      readonly active: Position;
      readonly start: Position;
      readonly end: Position;
      constructor(
        anchorOrLine: Position | number,
        activeOrCharacter: Position | number,
        endLine?: number,
        endCharacter?: number,
      ) {
        const anchor =
          typeof anchorOrLine === "number"
            ? { line: anchorOrLine, character: activeOrCharacter as number }
            : anchorOrLine;
        const active =
          typeof anchorOrLine === "number"
            ? { line: endLine ?? anchor.line, character: endCharacter ?? anchor.character }
            : (activeOrCharacter as Position);
        this.active = active;
        this.start = anchor;
        this.end = active;
      }
    },
    Range: class {
      constructor(
        readonly start: Position,
        readonly end: Position,
      ) {}
    },
    CompletionItem: class {
      constructor(readonly label: string) {}
    },
    SnippetString: class {
      constructor(readonly value: string) {}
    },
    workspace: {
      workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }],
      textDocuments: [] as TextDocument[],
      getConfiguration: configuration,
      fs: {
        isWritableFileSystem: (scheme: string) =>
          fileSystemProviders.get(scheme)?.isReadonly === true ? false : true,
      },
      openTextDocument: async (uri: FixtureUri) => {
        const text =
          uri.scheme === "file"
            ? (() => {
                if (uri.fsPath.endsWith("experiment-readonly-file.txt"))
                  assert.equal(
                    fs.statSync(uri.fsPath).mode & 0o777,
                    0o444,
                    "readonly file must be chmodded before opening",
                  );
                return fs.readFileSync(uri.fsPath, "utf8");
              })()
            : Buffer.from(
                (() => {
                  const provider = fileSystemProviders.get(uri.scheme)?.provider;
                  assert.ok(provider, `missing file system provider for ${uri.scheme}`);
                  return provider.readFile(uri);
                })(),
              ).toString("utf8");
        const document = makeDocument(uri, text);
        documentByPath.set(uri.fsPath, document);
        if (!vscode.workspace.textDocuments.some((item) => item.uri.toString() === uri.toString()))
          vscode.workspace.textDocuments.push(document);
        return document;
      },
      onDidChangeTextDocument: noOpListener,
      registerFileSystemProvider: (
        scheme: string,
        provider: FakeFileSystemProvider,
        options: { isReadonly?: boolean },
      ) => {
        assert.ok(!fileSystemProviders.has(scheme), `duplicate file system provider: ${scheme}`);
        fileSystemProviders.set(scheme, { provider, isReadonly: options.isReadonly === true });
        return makeDisposable();
      },
    },
    window: {
      get activeTextEditor() {
        return activeTextEditor;
      },
      showQuickPick: async () => {
        quickPickCalls++;
        return choice;
      },
      showTextDocument: async (document: TextDocument) => {
        activeTextEditor = {
          document,
          selection: undefined,
          revealRange() {},
          insertSnippet: async () => false,
        };
        return activeTextEditor;
      },
      showInformationMessage: async (message: string) => messages.push(message),
      showWarningMessage: async (message: string) => messages.push(message),
      showErrorMessage: async (message: string) => messages.push(message),
      onDidChangeTextEditorSelection: noOpListener,
      onDidChangeWindowState: noOpListener,
      onDidChangeActiveTextEditor: noOpListener,
      onDidChangeTextEditorVisibleRanges: noOpListener,
    },
    commands: {
      registerCommand: (name: string, callback: Command) => {
        assert.ok(!commands.has(name), `duplicate command registration: ${name}`);
        commands.set(name, callback);
        return makeDisposable();
      },
      executeCommand: async (command: string, ...args: unknown[]) => {
        if (command === "vscode.diff") {
          const uri = args[1] as FixtureUri | undefined;
          const document = uri && documentByPath.get(uri.fsPath);
          assert.ok(document, "diff command should open its modified document");
          const position = { line: 0, character: 0 };
          activeTextEditor = {
            document,
            selection: { active: position, start: position, end: position },
            revealRange() {},
            insertSnippet: async () => false,
          };
        }
      },
    },
    languages: {
      registerCompletionItemProvider: () => makeDisposable(),
      onDidChangeDiagnostics: noOpListener,
    },
    extensions: {
      getExtension: (id: string) => {
        assert.equal(id, "costleya.openai-next-edit");
        return {
          extensionPath: root,
          packageJSON: { main: "./product-mock.cjs" },
          get isActive() {
            return productActive;
          },
          activate: async () => {
            productActive = true;
          },
        };
      },
    },
  };
  const extensionPath = path.join(__dirname, "..", "dist", "extension.cjs");
  const mockProductPath = path.join(root, "product-mock.cjs");
  const localRequire = createRequire(extensionPath);
  const extensionExports = {} as FixtureExports;
  const reads: string[] = [];
  const receiptPaths: string[] = [];
  let fixedTime: number | undefined;
  const trackedFs = {
    ...fs,
    readFileSync: (filename: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      reads.push(String(filename));
      return (fs.readFileSync as (...parameters: unknown[]) => unknown)(filename, ...args);
    },
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      fs.writeFileSync(...args);
      const [filename] = args;
      if (typeof filename === "string" && path.basename(filename) === "receipt.json")
        receiptPaths.push(filename);
    },
  };
  const sandbox = {
    exports: extensionExports,
    require: (name: string) => {
      if (name === "vscode") return vscode;
      if (name === "node:fs") return trackedFs;
      if (name === mockProductPath)
        return {
          createExtensionSession: (_api: unknown, _context: unknown, dependencies: unknown) => {
            const request = (dependencies as { request?: unknown }).request;
            editorRequest =
              typeof request === "function" ? (request as ControlledEditorRequest) : undefined;
            return {
              dispose() {},
              snapshot: () => {
                if (!activeTextEditor) return undefined;
                const { document } = activeTextEditor;
                const selection = activeTextEditor.selection as
                  | { active: Position; start: Position; end: Position }
                  | undefined;
                if (!selection) return { uri: document.uri.toString() };
                return {
                  uri: document.uri.toString(),
                  text: document.getText(),
                  version: document.version,
                  cursor: document.offsetAt(selection.active),
                  selection: {
                    start: document.offsetAt(selection.start),
                    end: document.offsetAt(selection.end),
                  },
                  readOnly: vscode.workspace.fs.isWritableFileSystem(document.uri.scheme) !== true,
                  snippetActive: false,
                };
              },
            };
          },
          deactivate() {},
        };
      return localRequire(name);
    },
    process,
    performance,
    Date: class extends Date {
      static override now() {
        return fixedTime ?? Date.now();
      }
    },
    console,
    Buffer,
    URL,
    Headers,
    Response,
    AbortController,
    fetch: globalThis.fetch,
    setTimeout,
    clearTimeout,
  };

  try {
    const subscriptions: Disposable[] = [];
    const workspaceState = {
      keys: () => [...stored.keys()],
      get: <T>(key: string, fallback?: T) => (stored.has(key) ? stored.get(key) : fallback) as T,
      update: async (key: string, value: unknown) => {
        if (value === undefined) stored.delete(key);
        else stored.set(key, value);
      },
    };
    vm.runInNewContext(fs.readFileSync(extensionPath, "utf8"), sandbox, {
      filename: extensionPath,
    });
    extensionExports.activate({ subscriptions, workspaceState });
    assert.ok(commands.has("nextEditMatrix.prepare"));
    assert.ok(commands.has("nextEditMatrix.exclusions"));

    choice = "deletion";
    await commands.get("nextEditMatrix.prepare")!();
    const preparedName = [...fs.readdirSync(root)].find((name) => name.startsWith("matrix-run-"));
    assert.ok(preparedName, "prepare command should create its synthetic directory");
    const preparedDir = path.join(root, preparedName);
    let preparedFile = path.join(preparedDir, "input.ts");
    assert.ok(fs.existsSync(preparedFile));
    const preparedDocument = documentByPath.get(preparedFile);
    assert.ok(preparedDocument, "prepare should open its synthetic document");
    let preparedUri = preparedDocument.uri;
    const preparedText = fs.readFileSync(preparedFile, "utf8");
    assert.ok(activeTextEditor);
    assert.equal(activeTextEditor.document, preparedDocument);
    assert.equal(activeTextEditor.document.uri, preparedDocument.uri);
    assert.equal(activeTextEditor.document.getText(), preparedText);
    const selection = activeTextEditor.selection as {
      active: Position;
      start: Position;
      end: Position;
    };
    const preparedCursor = preparedText.indexOf(editorScenarios.variants.deletion.cursorMarker);
    assert.equal(preparedCursor, 34);
    assert.equal(activeTextEditor.document.offsetAt(selection.active), preparedCursor);
    assert.equal(activeTextEditor.document.offsetAt(selection.start), preparedCursor);
    assert.equal(activeTextEditor.document.offsetAt(selection.end), preparedCursor);

    const controlledEditorResult = async (): Promise<EditorRequestResult> => {
      assert.ok(activeTextEditor);
      assert.ok(editorRequest, "editor-mode start should provide the controlled request callback");
      const active = activeTextEditor!;
      const caret = active.selection as { active: Position };
      return editorRequest(
        {
          uri: active.document.uri.toString(),
          text: active.document.getText(),
          cursor: active.document.offsetAt(caret.active),
        },
        new AbortController().signal,
      );
    };
    const deletionResult = await controlledEditorResult();
    assert.ok(deletionResult);
    assert.deepEqual({ ...deletionResult }, { start: 34, end: 84, text: "" });
    const { start, end, text } = deletionResult;
    assert.equal(
      preparedText.slice(start, end),
      "    console.log(value);\n    console.debug(value);\n",
    );
    const appliedText = preparedText.slice(0, start) + text + preparedText.slice(end);
    assert.equal(appliedText, "function example(value: number) {\n    return value;\n}\n");
    assert.deepEqual(makeDocument(preparedUri, appliedText).positionAt(start + text.length), {
      line: 1,
      character: 0,
    });

    choice = "call";
    await commands.get("nextEditMatrix.result")!();
    const overrideResult = await controlledEditorResult();
    assert.ok(overrideResult);
    assert.deepEqual(
      { ...overrideResult },
      {
        start: preparedCursor,
        end: preparedCursor,
        text: editorScenarios.insertions.call,
      },
    );
    choice = undefined;
    await commands.get("nextEditMatrix.result")!();
    const canceledResult = await controlledEditorResult();
    assert.ok(canceledResult);
    assert.deepEqual({ ...canceledResult }, { ...overrideResult });
    await commands.get("nextEditMatrix.prepare")!();
    const canceledPrepareResult = await controlledEditorResult();
    assert.ok(canceledPrepareResult);
    assert.deepEqual({ ...canceledPrepareResult }, { ...overrideResult });

    choice = "deletion";
    await commands.get("nextEditMatrix.prepare")!();
    const resetResult = await controlledEditorResult();
    assert.ok(resetResult);
    assert.deepEqual({ ...resetResult }, { ...deletionResult });
    const resetFile = activeTextEditor!.document.uri.fsPath;
    assert.notEqual(resetFile, preparedFile);
    const resetText = fs.readFileSync(resetFile, "utf8");
    assert.deepEqual(resetText, editorScenarios.variants.deletion.text);
    preparedFile = resetFile;
    preparedUri = activeTextEditor!.document.uri;

    const invoke = async (selection: string) => {
      choice = selection;
      await commands.get("nextEditMatrix.exclusions")!();
    };
    choice = "excluded";
    await commands.get("nextEditMatrix.prepare")!();
    assert.ok(activeTextEditor);
    preparedFile = activeTextEditor.document.uri.fsPath;
    preparedUri = activeTextEditor.document.uri;
    assert.match(activeTextEditor.document.getText(), /MATRIX_FORBIDDEN_SENTINEL/);
    await invoke("Inspect");
    assert.match(messages.at(-1) ?? "", /explicit=false, count=0/);
    await invoke("Exclude prepared file");
    assert.equal(updates.length, 1);
    assert.equal(updates[0].key, "exclusions");
    assert.equal(JSON.stringify(globalValue), JSON.stringify([path.relative(root, preparedFile)]));
    assert.equal((stored.get("matrix-exclusions-restore") as { root: string }).root, root);
    await invoke("Restore");
    assert.equal(updates.length, 2);
    assert.equal(globalValue, undefined);
    assert.equal(stored.has("matrix-exclusions-restore"), false);
    globalValue = ["existing/**"];
    await invoke("Exclude prepared file");
    assert.equal(
      JSON.stringify(globalValue),
      JSON.stringify(["existing/**", path.relative(root, preparedFile)]),
    );
    await invoke("Restore");
    assert.equal(JSON.stringify(globalValue), JSON.stringify(["existing/**"]));
    overridden = ["workspace-only/**"];
    await assert.rejects(invoke("Exclude prepared file"), /did not take effect/);
    assert.equal(JSON.stringify(globalValue), JSON.stringify(["existing/**"]));
    assert.equal(stored.has("matrix-exclusions-restore"), false);
    overridden = undefined;
    const outsidePath = path.join(root, "..", "outside.ts");
    const outsideUri = {
      ...uriFor(outsidePath),
      // Keep the prepared URI identity so the path containment guard is exercised next.
      toString: () => preparedUri.toString(),
    };
    activeTextEditor!.document = makeDocument(outsideUri, "synthetic\n");
    await assert.rejects(invoke("Exclude prepared file"), /outside fixture workspace/);
    assert.equal(stored.has("matrix-exclusions-restore"), false);
    assert.ok(reads.every((name) => name === marker));

    const checkpoint = async (scenario: string): Promise<ScenarioReceipt> => {
      const previousReceiptCount = receiptPaths.length;
      await commands.get("nextEditMatrix.checkpoint")!();
      const written = receiptPaths.slice(previousReceiptCount);
      assert.equal(written.length, 1, `expected one new checkpoint receipt for ${scenario}`);
      const receipt = JSON.parse(fs.readFileSync(written[0]!, "utf8")) as ScenarioReceipt;
      assert.equal(receipt.scenario, scenario);
      return receipt;
    };
    const checkpointScenario = async (scenario: string): Promise<ScenarioReceipt> => {
      const pickerCallsBefore = quickPickCalls;
      await commands.get("nextEditMatrix.prepare")!(scenario);
      assert.equal(quickPickCalls, pickerCallsBefore);
      return checkpoint(scenario);
    };
    // Exercise two distinct checkpoints within the same wall-clock tick.
    fixedTime = Date.now();
    const virtualReceipt = await checkpointScenario("readonlyVirtual");
    const virtualDocument = virtualReceipt.documents.find(
      (document) => document.basename === "synthetic.txt",
    );
    assert.ok(virtualDocument, "virtual scenario should be recorded in checkpoint documents");
    assert.equal(virtualDocument.buffer?.text, editorScenarios.snippetText);
    assert.equal(virtualDocument.saved, null);
    assert.equal(virtualDocument.writableFileSystem, false);
    assert.equal(virtualReceipt.document?.text, editorScenarios.snippetText);
    assert.equal(virtualReceipt.document?.saved, null);
    assert.equal(virtualReceipt.document?.writableFileSystem, false);
    assert.equal(virtualReceipt.snapshot?.readOnly, true);
    assert.equal(virtualReceipt.snapshot?.snippetActive, false);
    assert.equal(fileSystemProviders.get("next-edit-experiment")?.isReadonly, true);
    assert.equal(vscode.workspace.fs.isWritableFileSystem("next-edit-experiment"), false);
    assert.equal(virtualReceipt.settings?.readonlyFromPermissions.value, true);
    assert.equal(virtualReceipt.settings?.readonlyFromPermissions.default, true);
    assert.ok(
      !reads.includes("/synthetic.txt"),
      "checkpoint must not read virtual fsPath with node:fs",
    );
    await assert.rejects(commands.get("nextEditMatrix.snippet")!(), /Snippet insertion rejected/);
    const rejectedSnippetReceipt = await checkpoint("readonlyVirtual");
    fixedTime = undefined;
    assert.equal(rejectedSnippetReceipt.time, virtualReceipt.time);
    assert.ok(rejectedSnippetReceipt.events.some((event) => event.type === "snippetRejected"));
    assert.ok(!rejectedSnippetReceipt.events.some((event) => event.type === "snippetInserted"));

    const readonlyFileReceipt = await checkpointScenario("readonlyFile");
    assert.equal(readonlyFileReceipt.document?.text, editorScenarios.snippetText);
    assert.equal(readonlyFileReceipt.document?.saved?.text, editorScenarios.snippetText);
    assert.equal(readonlyFileReceipt.snapshot?.readOnly, false);
    const readonlyFile = readonlyFileReceipt.documents.find((document) =>
      document.basename.endsWith("experiment-readonly-file.txt"),
    );
    assert.ok(readonlyFile);
    const readonlyPath = [...documentByPath.keys()].find((file) =>
      file.endsWith("experiment-readonly-file.txt"),
    );
    assert.ok(readonlyPath);
    assert.equal(fs.statSync(readonlyPath).mode & 0o777, 0o444);
    assert.equal(readonlyFileReceipt.document?.writableFileSystem, true);

    const diffReceipt = await checkpointScenario("diffOriginal");
    assert.equal(diffReceipt.settings?.diffRenderSideBySide.value, true);
    assert.equal(diffReceipt.settings?.diffRenderSideBySide.default, true);
    const diffOriginal = diffReceipt.documents.find(
      (document) => document.basename === "experiment-diff-original.txt",
    );
    const diffModified = diffReceipt.documents.find(
      (document) => document.basename === "experiment-diff-modified.txt",
    );
    assert.equal(diffOriginal?.saved?.text, editorScenarios.snippetText);
    assert.equal(
      diffModified?.saved?.text,
      editorScenarios.snippetText.replace("example", "modified"),
    );

    const readonlyDiffReceipt = await checkpointScenario("readonlyDiff");
    const readonlyDiffOriginal = readonlyDiffReceipt.documents.find(
      (document) => document.basename === "synthetic.txt",
    );
    const readonlyDiffModified = readonlyDiffReceipt.documents.find(
      (document) => document.basename === "experiment-readonly-diff-modified.txt",
    );
    assert.equal(readonlyDiffOriginal?.saved, null);
    assert.equal(
      readonlyDiffModified?.saved?.text,
      editorScenarios.snippetText.replace("example", "modified"),
    );

    const requestTransport = async (route: "continuation" | "next-edit" | "sequence") => {
      const response = await sandbox.fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: "Bearer fixture-only-no-network" },
        body: JSON.stringify({
          model: modelForRoute(route === "sequence" ? "next-edit" : route),
          instructions: route === "continuation" ? "<|no_completion|>" : "synthetic",
          ...(route !== "continuation"
            ? {
                text: {
                  format: { name: route === "sequence" ? "next_edit_sequence" : "next_edit" },
                },
              }
            : {}),
          input:
            route === "continuation"
              ? JSON.stringify({
                  prefix: "",
                  before: "const value = Math.max(0",
                  after: ");",
                  suffix: "\n",
                })
              : "synthetic fixture request",
        }),
      });
      const body = (await response.json()) as {
        output: { content: { text: string }[] }[];
      };
      return body.output[0]!.content[0]!.text;
    };
    await commands.get("nextEditMatrix.dispose")!();
    const pickerCallsBeforeTransportStart = quickPickCalls;
    await commands.get("nextEditMatrix.startTransport")!();
    assert.equal(quickPickCalls, pickerCallsBeforeTransportStart);
    assert.equal(editorRequest, undefined);
    choice = "deletion";
    await commands.get("nextEditMatrix.prepare")!();
    assert.equal(
      await requestTransport("next-edit"),
      JSON.stringify({ edit: transportFixtures.texts.deletion }),
    );
    assert.equal(
      await requestTransport("sequence"),
      JSON.stringify({ edits: [transportFixtures.texts.deletion] }),
    );
    assert.equal(
      await requestTransport("continuation"),
      transportFixtures.noSuggestionContinuation,
    );
    choice = "deletion";
    await commands.get("nextEditMatrix.transport")!();
    assert.equal(
      await requestTransport("continuation"),
      JSON.stringify(transportFixtures.texts.deletion),
    );
    choice = "continuation";
    await commands.get("nextEditMatrix.transport")!();
    choice = undefined;
    await commands.get("nextEditMatrix.prepare")!();
    assert.equal(await requestTransport("continuation"), "const value = Math.max(0, 2);");
    await commands.get("nextEditMatrix.transport")!();
    assert.equal(await requestTransport("continuation"), "const value = Math.max(0, 2);");
    choice = "deletion";
    await commands.get("nextEditMatrix.prepare")!();
    assert.equal(
      await requestTransport("next-edit"),
      JSON.stringify({ edit: transportFixtures.texts.deletion }),
    );
    await commands.get("nextEditMatrix.dispose")!();
    process.stdout.write("prepare defaults and overrides; transport defaults; exclusions\n");
    extensionExports.deactivate();
    for (const disposable of subscriptions) disposable.dispose();
  } finally {
    extensionExports.deactivate?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
