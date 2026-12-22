import { performance as monotonicPerformance } from "node:perf_hooks";
import fs, {
  mkdtempSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  realpathSync,
  renameSync,
  appendFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestFaker } from "./fixtures/faker";
import shortlistFixture from "./fixtures/extension-shortlist/typescript.json";
import type * as VSCode from "vscode";

const vscodeMock = vi.hoisted(() => ({}));
vi.mock("vscode", () => vscodeMock);
import { activate, createExtensionSession, deactivate } from "../src/extension";
import { HistoryTracker } from "../src/history";
import * as completion from "../src/completion";
import * as acceptanceModule from "../src/acceptance";
import * as anticipationModule from "../src/anticipation";
import * as contextModule from "../src/context";
import * as gitContext from "../src/context/git";
import * as lifecycleModule from "../src/lifecycle";
import * as credentialModule from "../src/credentials";
import type { SessionObservation } from "../src/shared/contracts";
import * as edits from "../src/edits";
import * as importRecognition from "../src/platform/missing-import";
import * as previewModule from "../src/presentation/edits";
import * as providerModule from "../src/provider";
import * as syntaxGate from "../src/completion/syntax-gate";

function fixtureAscii(length: number, fixture: string): string {
  const block = createTestFaker(fixture).string.alphanumeric(1024);
  return block.repeat(Math.ceil(length / block.length)).slice(0, length);
}

function event<T>() {
  const listeners = new Set<(value: T) => unknown>();
  return {
    subscribe: (listener: (value: T) => unknown) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    fire: (value: T) => Array.from(listeners, (listener) => listener(value)),
    get size() {
      return listeners.size;
    },
  };
}
async function bounded<T>(promise: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for streamed request")), 2000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function setup() {
  const changes = event<any>();
  const selection = event<any>();
  const active = event<any>();
  const windowState = event<any>();
  const visible = event<any>();
  const configuration = event<any>();
  const opened = event<any>();
  const closed = event<any>();
  const folders = event<any>();
  const diagnosticsChanged = event<any>();
  const panelClosed = event<void>();
  const appendOutputLine = vi.fn<(line: string) => void>();
  const settings: Record<string, unknown> = { apiKey: "test-key" };
  const filesystem = { writable: true };
  const editorEvents = { selectionDuringEdit: false };
  let inlineProvider: any;
  let editProvider: any;
  let contentProvider: any;
  const commands = new Map<string, (...args: any[]) => unknown>();
  const uri = (path: string) => ({
    scheme: "file",
    fsPath: path,
    toString: () => pathToFileURL(path).toString(),
  });
  const root = uri(process.cwd());
  const document = {
    uri: uri(`${process.cwd()}/src/extension.ts`),
    version: 1,
    languageId: "typescript",
    text: "a😀bc",
    getText() {
      return this.text;
    },
    offsetAt(position: { line: number; character: number }) {
      return (
        this.text
          .split("\n")
          .slice(0, position.line)
          .reduce((n, line) => n + line.length + 1, 0) + position.character
      );
    },
    positionAt(offset: number) {
      const parts = this.text.slice(0, offset).split("\n");
      return { line: parts.length - 1, character: parts[parts.length - 1]!.length };
    },
  };
  const position = (character: number) => ({ line: 0, character });
  const editor = {
    document,
    selection: { active: position(3), start: position(1), end: position(3) },
    selections: [1],
    setDecorations: vi.fn(),
    edit: async (callback: (builder: { replace: (range: any, text: string) => void }) => void) => {
      callback({
        replace: (range, text) => {
          const start = document.offsetAt(range.start),
            end = document.offsetAt(range.end);
          document.text = document.text.slice(0, start) + text + document.text.slice(end);
          document.version++;
          changes.fire({
            document,
            contentChanges: [{ rangeOffset: start, rangeLength: end - start, text }],
          });
        },
      });
      if (editorEvents.selectionDuringEdit) selection.fire({ textEditor: editor });
      return true;
    },
    visibleRanges: [],
    revealRange: vi.fn(),
  };
  const disposable = () => ({ dispose: vi.fn() });
  const api = {
    EventEmitter: class {
      event = () => disposable();
      fire() {}
      dispose() {}
    },
    Uri: {
      parse: (value: string) => ({
        scheme: value.split(":")[0],
        fsPath: value.startsWith("file:") ? fileURLToPath(value) : "",
        toString: () => value,
      }),
    },
    Range: class {
      constructor(
        public start: unknown,
        public end: unknown,
      ) {}
    },
    Selection: class {
      constructor(
        public start: unknown,
        public end: unknown,
      ) {}
      get active() {
        return this.end;
      }
    },
    ThemeColor: class {},
    StatusBarAlignment: { Right: 1 },
    ViewColumn: { Beside: 2 },
    workspace: {
      fs: { isWritableFileSystem: () => filesystem.writable },
      workspaceFolders: [{ uri: root }],
      getWorkspaceFolder: () => ({ uri: root }),
      textDocuments: [document],
      getConfiguration: () => ({
        get: (key: string, fallback: unknown) => settings[key] ?? fallback,
        inspect: (key: string) => ({ globalValue: settings[key] }),
        update: vi.fn(),
      }),
      registerTextDocumentContentProvider: (_scheme: string, provider: unknown) => {
        contentProvider = provider;
        return disposable();
      },
      openTextDocument: vi.fn(async (uri) => ({ uri })),
      onDidOpenTextDocument: opened.subscribe,
      onDidCloseTextDocument: closed.subscribe,
      onDidChangeWorkspaceFolders: folders.subscribe,
      onDidChangeTextDocument: changes.subscribe,
      onDidChangeConfiguration: configuration.subscribe,
    },
    window: {
      activeTextEditor: editor,
      state: { focused: true },
      showTextDocument: vi.fn(),
      createStatusBarItem: () => ({ ...disposable(), show: vi.fn() }),
      createOutputChannel: () => ({ ...disposable(), appendLine: appendOutputLine, show: vi.fn() }),
      createTextEditorDecorationType: disposable,
      createWebviewPanel: () => ({
        ...disposable(),
        webview: { html: "" },
        onDidDispose: panelClosed.subscribe,
      }),
      onDidChangeTextEditorSelection: selection.subscribe,
      onDidChangeActiveTextEditor: active.subscribe,
      onDidChangeWindowState: windowState.subscribe,
      onDidChangeTextEditorVisibleRanges: visible.subscribe,
    },
    languages: {
      getDiagnostics: vi.fn().mockReturnValue([]),
      onDidChangeDiagnostics: diagnosticsChanged.subscribe,
      registerInlineCompletionItemProvider: (
        _selector: unknown,
        provider: unknown,
        metadata?: unknown,
      ) => {
        if (metadata) editProvider = provider;
        else inlineProvider = provider;
        return disposable();
      },
    },
    commands: {
      registerCommand: (id: string, handler: (...args: any[]) => unknown) => {
        if (commands.has(id)) throw new Error(`duplicate command ${id}`);
        commands.set(id, handler);
        return { dispose: () => commands.delete(id) };
      },
      executeCommand: vi.fn((id: string, ...args: unknown[]) => commands.get(id)?.(...args)),
    },
    TextDocumentChangeReason: { Undo: 1, Redo: 2 },
    TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
    EndOfLine: { LF: 1, CRLF: 2 },
  };
  const context = {
    subscriptions: [] as VSCode.Disposable[],
    workspaceState: { get: () => undefined, update: async () => {} },
  };
  return {
    api: api as unknown as Omit<typeof VSCode, "languages"> & {
      languages: Omit<typeof VSCode.languages, "getDiagnostics"> & {
        getDiagnostics: typeof api.languages.getDiagnostics;
      };
      workspace: { -readonly [K in keyof typeof VSCode.workspace]: (typeof VSCode.workspace)[K] };
      window: { -readonly [K in keyof typeof VSCode.window]: (typeof VSCode.window)[K] };
    },
    context: context as unknown as {
      -readonly [K in keyof VSCode.ExtensionContext]: VSCode.ExtensionContext[K];
    },
    document,
    editor,
    changes,
    selection,
    active,
    configuration,
    windowState,
    opened,
    closed,
    folders,
    diagnosticsChanged,
    panelClosed,
    appendOutputLine,
    settings,
    filesystem,
    editorEvents,
    get contentProvider() {
      return contentProvider;
    },
    get inlineProvider() {
      return inlineProvider;
    },
    get editProvider() {
      return editProvider;
    },
    commands,
  };
}

function delayedCompletionFixture(prefix = "const value = ", seedHistory = false, suffix = "") {
  const h = setup();
  h.document.text = seedHistory ? suffix : prefix + suffix;
  const offset = seedHistory ? 0 : prefix.length;
  const initial = h.document.positionAt(offset);
  h.editor.selection = { active: initial, start: initial, end: initial };
  let finish!: (response: Response) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const response = (text: string) =>
    new Response(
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
  const anchors = (index: number): { before: string; after: string } => {
    const call = fetch.mock.calls[index]!;
    return JSON.parse(JSON.parse(String(call[1].body)).input);
  };
  const fetch = vi
    .fn()
    .mockImplementationOnce(() => {
      entered();
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    })
    .mockImplementation(() => {
      const { before, after } = anchors(fetch.mock.calls.length - 1);
      return Promise.resolve(response(`${before}fresh;${after}`));
    });
  vi.stubGlobal("fetch", fetch);
  const session = createExtensionSession(h.api, h.context);
  if (seedHistory) {
    h.document.text = prefix + suffix;
    h.document.version++;
    h.changes.fire({
      document: h.document,
      contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: prefix }],
    });
    const position = h.document.positionAt(prefix.length);
    h.editor.selection = { active: position, start: position, end: position };
    h.selection.fire({ textEditor: h.editor });
  }
  return {
    h,
    offset: prefix.length,
    initial,
    started,
    fetch,
    response,
    session,
    finish: (insertion = "a+b;") => {
      const { before, after } = anchors(0);
      finish(response(before + insertion + after));
    },
    finishRaw: (text: string) => finish(response(text)),
  };
}

function intelliSenseShortlistFixture(observeDiagnostic?: (event: SessionObservation) => void) {
  const h = setup();
  const { beforeTyping, typedText, receiver, suffix, candidates, guidedInsertion } =
    shortlistFixture.typedFragment;
  const prefix = beforeTyping + typedText;
  h.document.languageId = shortlistFixture.languageId;
  h.document.text = beforeTyping + suffix;
  const cursor = h.document.positionAt(prefix.length);
  const start = h.document.positionAt(receiver.length);
  const beforeCursor = h.document.positionAt(beforeTyping.length);
  h.editor.selection = { active: beforeCursor, start: beforeCursor, end: beforeCursor };
  Object.assign(h.document, {
    lineAt: () => ({ text: h.document.text }),
    getWordRangeAtPosition: () => ({ start, end: cursor }),
  });
  const lookup = vi.fn<() => unknown>().mockResolvedValue({ items: candidates });
  h.commands.set("vscode.executeCompletionItemProvider", lookup);
  const decisions = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      answers: [
        {
          name: "completion",
          type: "choice",
          choice: "candidate_0",
          confidence: 0.91,
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", decisions);
  const request = vi.fn<providerModule.ModelProvider["request"]>().mockResolvedValue({
    status: "completed",
    text: prefix + guidedInsertion + suffix,
  });
  vi.spyOn(providerModule, "createModelProvider").mockReturnValue({ request, dispose: vi.fn() });
  const session = createExtensionSession(h.api, h.context, { observeDiagnostic });
  h.document.text = prefix + suffix;
  h.document.version++;
  h.editor.selection = { active: cursor, start: cursor, end: cursor };
  h.changes.fire({
    document: h.document,
    contentChanges: [{ rangeOffset: beforeTyping.length, rangeLength: 0, text: typedText }],
  });
  h.selection.fire({ textEditor: h.editor });
  const items = () =>
    h.inlineProvider.provideInlineCompletionItems(
      h.document,
      cursor,
      {},
      { isCancellationRequested: false },
    );
  return { h, session, cursor, prefix, suffix, items, lookup, decisions, request };
}

function recentFixture() {
  const h = setup();
  const directory = mkdtempSync(join(tmpdir(), "next-edit-recent-"));
  const asUri = (file: string) => ({
    scheme: "file",
    fsPath: file,
    toString: () => pathToFileURL(file).toString(),
  });
  const root = asUri(directory),
    active = asUri(join(directory, "a.ts")),
    related = asUri(join(directory, "b.ts"));
  writeFileSync(active.fsPath, 'import { b } from "./b";\nconst x = b;');
  writeFileSync(related.fsPath, "export const b = 'disk-old';");
  h.document.uri = active;
  h.document.text = 'import { b } from "./b";\nconst x = b;';
  h.editor.selection = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 1 },
    active: { line: 0, character: 1 },
  };
  const openRelated = {
    uri: related,
    version: 1,
    languageId: "typescript",
    text: "export const b = 'unsaved';",
    positionAt(offset: number) {
      return { line: 0, character: Math.min(offset, this.text.length) };
    },
    getText(range?: { start: { character: number }; end: { character: number } }) {
      return range ? this.text.slice(range.start.character, range.end.character) : this.text;
    },
  };
  const docs = h.api.workspace.textDocuments as unknown as object[];
  docs.push(openRelated);
  h.api.workspace.workspaceFolders = [
    { uri: root, name: "fixture", index: 0 } as unknown as VSCode.WorkspaceFolder,
  ];
  h.api.workspace.getWorkspaceFolder = (() => ({
    uri: root,
    name: "fixture",
    index: 0,
  })) as unknown as typeof h.api.workspace.getWorkspaceFolder;
  const state = new Map<string, unknown>();
  h.context.workspaceState = {
    get: (key: string) => state.get(key),
    update: async (key: string, value: unknown) => {
      state.set(key, value);
    },
    keys: () => [...state.keys()],
    setKeysForSync: () => {},
  } as unknown as VSCode.Memento;
  const envelope = {
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: '{"edits":[]}' }],
      },
    ],
  };
  const fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(envelope)));
  const relatedFrom = (call: number) => {
    const payload = JSON.parse(String(fetch.mock.calls[call][1].body));
    const parts = payload.input[0].content.map((part: { text: string }) => JSON.parse(part.text));
    return parts.find((part: { related?: unknown }) => part.related).related as {
      path: string;
      text: string;
    }[];
  };
  return {
    h,
    directory,
    active,
    related,
    openRelated,
    docs,
    state,
    fetch,
    relatedFrom,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function fixtureGit(directory: string, ...args: string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  );
  Object.assign(env, {
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.test",
  });
  return execFileSync("git", args, { cwd: directory, env, encoding: "utf8", stdio: "pipe" });
}

describe("extension editor boundary", () => {
  let savedFetch: typeof globalThis.fetch;
  let unexpectedFetch: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.spyOn(gitContext, "getGitContextState").mockResolvedValue("existing");
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor() {
          throw new Error("WebSocket disabled in extension tests");
        }
      },
    );
    savedFetch = globalThis.fetch;
    unexpectedFetch = vi
      .fn()
      .mockRejectedValue(new Error("Unexpected network request in extension test"));
    globalThis.fetch = unexpectedFetch as typeof globalThis.fetch;
  });
  afterEach(() => {
    try {
      expect(unexpectedFetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      globalThis.fetch = savedFetch;
      vi.restoreAllMocks();
    }
  });
  it("disposes the provider when settings replace it and when the session ends", () => {
    const providers: { dispose: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> }[] =
      [];
    const create = vi.spyOn(providerModule, "createModelProvider").mockImplementation(() => {
      const provider = { dispose: vi.fn(), request: vi.fn() };
      providers.push(provider);
      return provider;
    });
    const h = setup();
    const session = createExtensionSession(h.api, h.context);
    expect(providers).toHaveLength(1);
    h.configuration.fire({ affectsConfiguration: (name: string) => name === "openaiNextEdit" });
    expect(providers).toHaveLength(2);
    expect(providers[0]!.dispose).toHaveBeenCalledOnce();
    session.dispose();
    expect(providers[1]!.dispose).toHaveBeenCalledOnce();
    create.mockRestore();
  });
  it("captures current document and UTF-16 selection and advances configuration revision only for relevant changes", () => {
    const h = setup();
    const session = createExtensionSession(h.api, h.context);
    const first = session.snapshot()!;
    expect(Object.isFrozen(first)).toBe(true);
    expect(first).toMatchObject({
      uri: h.document.uri.toString(),
      workspace: pathToFileURL(process.cwd()).toString(),
      version: 1,
      text: "a😀bc",
      languageId: "typescript",
      cursor: 3,
      selection: { start: 1, end: 3 },
      configurationRevision: 0,
    });
    h.document.text = "new";
    h.document.version = 2;
    h.configuration.fire({ affectsConfiguration: () => false });
    expect(session.snapshot()?.configurationRevision).toBe(0);
    h.configuration.fire({ affectsConfiguration: () => true });
    expect(session.snapshot()).toMatchObject({ version: 2, text: "new", configurationRevision: 1 });
    expect(first).toMatchObject({ version: 1, text: "a😀bc", configurationRevision: 0 });
    session.dispose();
  });

  it("cancels an in-flight request on editor change and ignores its late result", async () => {
    const h = setup();
    let resolve!: (value: { start: number; end: number; text: string }) => void;
    let entered!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((r) => {
      entered = r;
    });
    const request = vi.fn((_snapshot, signal: AbortSignal) => {
      entered(signal);
      return new Promise<{ start: number; end: number; text: string }>((r) => {
        resolve = r;
      });
    });
    const session = createExtensionSession(h.api, h.context, { request });
    const work = session.trigger("manual");
    const signal = await started;
    h.selection.fire({ textEditor: h.editor });
    expect(signal.aborted).toBe(true);
    resolve({ start: 3, end: 3, text: "late" });
    await work;
    expect(h.api.commands.executeCommand).not.toHaveBeenCalledWith(
      "editor.action.inlineSuggest.trigger",
    );
    session.dispose();
  });

  it("disposes registrations and listeners once and permits a fresh activation", () => {
    const h = setup();
    const first = createExtensionSession(h.api, h.context);
    for (const id of [
      "requestSuggestion",
      "acceptSuggestion",
      "dismissSuggestion",
      "navigateSuggestion",
    ]) {
      expect(h.commands.has(`openaiNextEdit.${id}`)).toBe(true);
    }
    expect(h.changes.size).toBeGreaterThan(0);
    first.dispose();
    first.dispose();
    expect(h.commands.size).toBe(0);
    expect(h.changes.size).toBe(0);
    expect(h.selection.size).toBe(0);
    const second = createExtensionSession(h.api, h.context);
    expect(h.commands.has("openaiNextEdit.acceptSuggestion")).toBe(true);
    second.dispose();
    expect(h.commands.size).toBe(0);
  });

  it.each(["failed command", "wrong cursor"] as const)(
    "allows a later automatic request after %s invalidates a streamed suggestion",
    async (failure) => {
      const h = setup();
      h.document.text = "alpha beta";
      const cursor = { line: 0, character: 5 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const first = { kind: "edit", anchor: "alpha", occurrence: 0, replacement: "alpha!" };
      let emit!: (delta: string) => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const request = vi
        .fn<providerModule.ModelProvider["request"]>()
        .mockImplementationOnce((_prompt, _signal, _observer, onDelta) => {
          if (!onDelta) throw new Error("Expected streamed next-edit request");
          emit = onDelta;
          entered();
          return new Promise(() => {});
        })
        .mockResolvedValue({ status: "completed", text: '{"edits":[]}' });
      vi.spyOn(providerModule, "createModelProvider").mockReturnValue({
        request,
        dispose: vi.fn(),
      });
      const session = createExtensionSession(h.api, h.context);
      try {
        const work = session.trigger("manual");
        await bounded(started);
        emit(`{"edits":[${JSON.stringify(first)}`);
        await bounded(work);
        if (failure === "failed command") {
          h.editor.edit = vi.fn().mockResolvedValue(false);
          expect(
            await bounded(Promise.resolve(h.commands.get("openaiNextEdit.acceptSuggestion")!())),
          ).toBe(false);
        } else {
          const [item] = h.editProvider.provideInlineCompletionItems(
            h.document,
            cursor,
            {},
            { isCancellationRequested: false },
          );
          expect(item).toBeDefined();
          h.document.text = "alpha! beta";
          h.document.version++;
          h.changes.fire({
            document: h.document,
            contentChanges: [{ rangeOffset: 0, rangeLength: 5, text: "alpha!" }],
          });
          const wrong = { line: 0, character: 0 };
          h.editor.selection = { active: wrong, start: wrong, end: wrong };
          Object.defineProperty(h.editor, "selection", {
            configurable: true,
            get: () => ({ active: wrong, start: wrong, end: wrong }),
            set: () => {},
          });
          h.commands.get(item.command.command)!(...item.command.arguments);
        }
        await bounded(session.trigger("automatic"));
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        session.dispose();
      }
    },
  );

  it.each([
    ["disabled", { enabled: false }],
    ["missing credentials", { apiKey: "" }],
    ["excluded", { exclusions: ["**"] }],
    ["invalid exclusions", { exclusions: [42] }],
  ])("does not request when %s and recovers after settings change", async (_name, settings) => {
    const h = setup();
    Object.assign(h.settings, settings);
    const oldKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      expect(request).not.toHaveBeenCalled();
      Object.assign(h.settings, { enabled: true, apiKey: "test-key", exclusions: [] });
      h.configuration.fire({ affectsConfiguration: () => true });
      await session.trigger("manual");
      expect(request).toHaveBeenCalledOnce();
    } finally {
      if (oldKey !== undefined) process.env.OPENAI_API_KEY = oldKey;
      session.dispose();
    }
  });

  it("does not request without an active editor or when the window loses focus", async () => {
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    h.api.window.activeTextEditor = undefined;
    expect(session.snapshot()).toBeUndefined();
    await session.trigger("manual");
    h.api.window.activeTextEditor = h.editor as unknown as VSCode.TextEditor;
    h.api.window.state = { focused: false, active: false };
    h.windowState.fire({ focused: false });
    await session.trigger("manual");
    expect(request).not.toHaveBeenCalled();
    session.dispose();
  });

  it("presents an inline insertion, exposes a native item and dismisses it on rejection", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "next" }),
    });
    await session.trigger("manual");
    expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
      "editor.action.inlineSuggest.trigger",
    );
    const items = h.inlineProvider.provideInlineCompletionItems(
      h.document,
      position,
      {},
      { isCancellationRequested: false },
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      insertText: "next",
      command: { command: "openaiNextEdit.acknowledgeInline" },
    });
    h.inlineProvider.handleEndOfLifetime(items[0], { kind: 1 });
    expect(h.api.commands.executeCommand).toHaveBeenCalledWith("editor.action.inlineSuggest.hide");
    expect(
      h.inlineProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      ),
    ).toEqual([]);
    session.dispose();
  });

  it("coalesces repeated manual requests while a streamed sequence is pending and visible", async () => {
    const h = setup();
    h.document.text = "alpha beta";
    const cursor = { line: 0, character: 5 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const first = { kind: "edit", anchor: "alpha", occurrence: 0, replacement: "ALPHA" };
    const second = { kind: "edit", anchor: "ALPHA beta", occurrence: 0, replacement: "ALPHA BETA" };
    let emit!: (delta: string) => void;
    let finish!: (result: providerModule.ProviderOutcome) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const request = vi.fn<providerModule.ModelProvider["request"]>(
      (_prompt, _signal, _observer, onDelta) => {
        if (!onDelta) throw new Error("Expected streamed next-edit request");
        emit = onDelta;
        entered();
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    vi.spyOn(providerModule, "createModelProvider").mockReturnValue({ request, dispose: vi.fn() });
    const session = createExtensionSession(h.api, h.context);
    try {
      const one = session.trigger("manual");
      await bounded(started);
      const two = session.trigger("manual");
      emit(`{"edits":[${JSON.stringify(first)}`);
      await bounded(Promise.all([one, two]));
      await bounded(session.trigger("manual"));
      expect(request).toHaveBeenCalledOnce();
      emit(`,${JSON.stringify(second)}`);
      finish({ status: "completed", text: JSON.stringify({ edits: [first, second] }) });
      expect(
        await bounded(Promise.resolve(h.commands.get("openaiNextEdit.acceptSuggestion")!())),
      ).toBe(true);
      await Promise.resolve();
      expect(
        await bounded(Promise.resolve(h.commands.get("openaiNextEdit.acceptSuggestion")!())),
      ).toBe(true);
      expect(h.document.text).toBe("ALPHA BETA");
    } finally {
      session.dispose();
    }
  });

  it.each(["buffered", "streamed"] as const)(
    "resumes anticipation after a single %s next edit completes",
    async (mode) => {
      const h = setup();
      h.document.text = "a\nnext";
      const cursor = { line: 0, character: 1 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const first = { kind: "edit", anchor: "a", occurrence: 0, replacement: "a!" };
      const text = JSON.stringify({ edits: [first] });
      let emit!: (delta: string) => void;
      let finish!: (result: providerModule.ProviderOutcome) => void;
      let entered!: () => void, speculativeEntered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const speculative = new Promise<void>((resolve) => {
        speculativeEntered = resolve;
      });
      const request = vi
        .fn<providerModule.ModelProvider["request"]>()
        .mockImplementationOnce((_prompt, _signal, _observe, onDelta) => {
          if (!onDelta) throw new Error("Expected streamed next-edit request");
          emit = onDelta;
          entered();
          return mode === "buffered"
            ? Promise.resolve({ status: "completed", text })
            : new Promise((resolve) => {
                finish = resolve;
              });
        })
        .mockImplementationOnce(async () => {
          speculativeEntered();
          return { status: "completed", text: '{"edit":null}' };
        });
      vi.spyOn(providerModule, "createModelProvider").mockReturnValue({
        request,
        dispose: vi.fn(),
      });
      const session = createExtensionSession(h.api, h.context);
      try {
        const work = session.trigger("manual");
        await bounded(started);
        if (mode === "streamed") emit(text.slice(0, -2));
        await bounded(work);
        expect(
          await bounded(Promise.resolve(h.commands.get("openaiNextEdit.acceptSuggestion")!())),
        ).toBe(true);
        if (mode === "streamed") finish({ status: "completed", text });
        await bounded(speculative);
        expect(request).toHaveBeenCalledTimes(2);
        expect(h.document.text).toBe("a!\nnext");
      } finally {
        session.dispose();
      }
    },
  );

  it.each(["invalid", "suppressed"] as const)(
    "rejects a streamed %s first edit without publishing it",
    async (kind) => {
      const h = setup();
      h.document.text = "alpha beta";
      const cursor = { line: 0, character: 5 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const first =
        kind === "invalid"
          ? { kind: "edit", anchor: "missing", occurrence: 0, replacement: "new" }
          : { kind: "edit", anchor: "alpha", occurrence: 0, replacement: "alpha" };
      let emit!: (delta: string) => void, finish!: (result: providerModule.ProviderOutcome) => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const request = vi.fn<providerModule.ModelProvider["request"]>(
        (_prompt, _signal, _observer, onDelta) => {
          if (!onDelta) throw new Error("Expected streamed next-edit request");
          emit = onDelta;
          entered();
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      );
      vi.spyOn(providerModule, "createModelProvider").mockReturnValue({
        request,
        dispose: vi.fn(),
      });
      const session = createExtensionSession(h.api, h.context);
      try {
        const work = session.trigger("manual");
        await bounded(started);
        emit(`{"edits":[${JSON.stringify(first)}`);
        await bounded(work);
        finish({ status: "completed", text: JSON.stringify({ edits: [first] }) });
        expect(
          await bounded(Promise.resolve(h.commands.get("openaiNextEdit.acceptSuggestion")!())),
        ).toBe(false);
        expect(h.document.text).toBe("alpha beta");
      } finally {
        session.dispose();
      }
    },
  );

  it.each(["fresh", "moved"] as const)(
    "starts independent FIM before a destructive stream finishes and handles %s context",
    async (state) => {
      const h = setup();
      const before = "const count = 1;\nfunction f() {\n  todo();\n}";
      const after = before.replace("1", "2");
      h.document.text = before;
      const cursor = { line: 0, character: "const count = 2".length };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      let emit!: (delta: string) => void;
      let streamSignal!: AbortSignal;
      let finishFim!: (result: providerModule.ProviderOutcome) => void;
      let streamStarted!: () => void, fimStarted!: () => void;
      const streamReady = new Promise<void>((resolve) => {
        streamStarted = resolve;
      });
      const fimReady = new Promise<void>((resolve) => {
        fimStarted = resolve;
      });
      const request = vi
        .fn<providerModule.ModelProvider["request"]>()
        .mockImplementationOnce((_prompt, signal, _observer, onDelta) => {
          if (!onDelta || !signal) throw new Error("Expected streamed request");
          emit = onDelta;
          streamSignal = signal;
          streamStarted();
          return new Promise(() => {});
        })
        .mockImplementationOnce(() => {
          fimStarted();
          return new Promise((resolve) => {
            finishFim = resolve;
          });
        });
      vi.spyOn(providerModule, "createModelProvider").mockReturnValue({
        request,
        dispose: vi.fn(),
      });
      const session = createExtensionSession(h.api, h.context);
      try {
        h.document.text = after;
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: before.indexOf("1"), rangeLength: 1, text: "2" }],
        });
        const work = session.trigger("automatic");
        await bounded(streamReady);
        emit(
          `{"edits":[${JSON.stringify({ kind: "edit", anchor: after, occurrence: 0, replacement: "const count = 2;\nfunction f() {\n  \n}" })}`,
        );
        await bounded(fimReady);
        expect(streamSignal.aborted).toBe(true);
        expect(request).toHaveBeenCalledTimes(2);
        if (state === "moved") {
          const moved = { line: 0, character: 0 };
          h.editor.selection = { active: moved, start: moved, end: moved };
          h.selection.fire({ textEditor: h.editor });
        }
        finishFim({ status: "completed", text: "const count = 2 + 1;" });
        await bounded(work);
        const items = h.inlineProvider.provideInlineCompletionItems(
          h.document,
          h.editor.selection.active,
          {},
          { isCancellationRequested: false },
        );
        expect(items.map((item: { insertText: string }) => item.insertText)).toEqual(
          state === "fresh" ? [" + 1"] : [],
        );
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        session.dispose();
      }
    },
  );

  it.each(["before", "during", "selection"] as const)(
    "discards a follower after %s invalidation during recognition",
    async (when) => {
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
      const first = { kind: "edit", anchor: "x", occurrence: 0, replacement: "y" };
      const anchor = 'import { b } from "./b";\nconst y = b;';
      const second = {
        kind: "edit",
        anchor,
        occurrence: 0,
        replacement: `import { z } from "./z";\n${anchor}`,
      };
      let actionEntered!: () => void, releaseAction!: (actions: unknown[]) => void;
      const actionStarted = new Promise<void>((resolve) => {
        actionEntered = resolve;
      });
      const execute = vi.mocked(f.h.api.commands.executeCommand);
      execute.mockImplementation((command, ...args) => {
        if (command === "vscode.executeCodeActionProvider") {
          actionEntered();
          return new Promise((resolve) => {
            releaseAction = resolve;
          });
        }
        return Promise.resolve(f.h.commands.get(command)?.(...args));
      });
      let emit!: (delta: string) => void, finish!: (result: providerModule.ProviderOutcome) => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const request = vi.fn<providerModule.ModelProvider["request"]>(
        (_prompt, _signal, _observer, onDelta) => {
          if (!onDelta) throw new Error("Expected streamed next-edit request");
          emit = onDelta;
          entered();
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      );
      vi.spyOn(providerModule, "createModelProvider").mockReturnValue({
        request,
        dispose: vi.fn(),
      });
      const session = createExtensionSession(f.h.api, f.h.context);
      try {
        const work = session.trigger("manual");
        await bounded(started);
        emit(`{"edits":[${JSON.stringify(first)}`);
        await bounded(work);
        expect(
          await bounded(Promise.resolve(f.h.commands.get("openaiNextEdit.acceptSuggestion")!())),
        ).toBe(true);
        if (when === "before") writeFileSync(f.related.fsPath, "export const b = 'changed';");
        emit(`,${JSON.stringify(second)}`);
        finish({ status: "completed", text: JSON.stringify({ edits: [first, second] }) });
        if (when !== "before") {
          await bounded(actionStarted);
          if (when === "during") writeFileSync(f.related.fsPath, "export const b = 'changed';");
          else {
            const moved = { line: 1, character: 0 };
            f.h.editor.selection = { active: moved, start: moved, end: moved };
            f.h.selection.fire({ textEditor: f.h.editor });
          }
          releaseAction([]);
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(
          await bounded(Promise.resolve(f.h.commands.get("openaiNextEdit.acceptSuggestion")!())),
        ).toBe(false);
        expect(f.h.document.text).toContain("const y = b;");
      } finally {
        session.dispose();
        f.cleanup();
      }
    },
  );

  it.each(["active", "superseded"] as const)(
    "handles a %s sequence generator rejection without affecting newer work",
    async (state) => {
      const h = setup();
      h.document.text = "alpha beta";
      const cursor = { line: 0, character: 5 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      let reject!: (error: Error) => void, entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const generate = vi
        .spyOn(edits, "generateNextEdits")
        .mockImplementationOnce((request, _provider, onEdit, _signal, onInvalid) => {
          const first = {
            uri: request.snapshot.uri,
            version: request.snapshot.version,
            start: 0,
            end: 5,
            expectedText: "alpha",
            text: "ALPHA",
          };
          if (state === "superseded") onEdit(first);
          entered();
          return new Promise((_resolve, fail) => {
            reject = (error) => {
              if (state === "superseded") {
                onEdit(first);
                onInvalid?.({ status: "invalid" });
              }
              fail(error);
            };
          });
        })
        .mockResolvedValue({ status: "no_edit" });
      const session = createExtensionSession(h.api, h.context);
      try {
        const work = session.trigger("manual");
        await bounded(started);
        if (state === "superseded") {
          await bounded(work);
          await h.commands.get("openaiNextEdit.dismissSuggestion")!();
          expect(session.publish(session.snapshot()!, { start: 6, end: 10, text: "BETA" })).toBe(
            true,
          );
        }
        reject(new Error("generator failed"));
        if (state === "active") {
          await bounded(work);
          await bounded(session.trigger("manual"));
          expect(generate).toHaveBeenCalledTimes(2);
        } else {
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(
            await bounded(Promise.resolve(h.commands.get("openaiNextEdit.acceptSuggestion")!())),
          ).toBe(true);
          expect(h.document.text).toBe("alpha BETA");
        }
      } finally {
        session.dispose();
      }
    },
  );

  it.each(["first recognition", "follower recognition", "presentation", "acceptance"] as const)(
    "retires the sequence after %s fails and allows a new automatic request",
    async (failure) => {
      const h = setup();
      h.document.text = "alpha beta";
      const cursor = { line: 0, character: 5 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const edit = (anchor: string) => ({
        kind: "edit",
        anchor,
        occurrence: 0,
        replacement: anchor.toUpperCase(),
      });
      const request = vi
        .fn<providerModule.ModelProvider["request"]>()
        .mockResolvedValueOnce({
          status: "completed",
          text: JSON.stringify({ edits: [edit("alpha"), edit("beta")] }),
        })
        .mockResolvedValue({ status: "completed", text: '{"edits":[]}' });
      vi.spyOn(providerModule, "createModelProvider").mockReturnValue({
        request,
        dispose: vi.fn(),
      });
      const recognize = vi.spyOn(importRecognition, "missingImportCursor");
      if (failure === "follower recognition") recognize.mockResolvedValueOnce(undefined);
      if (failure.endsWith("recognition"))
        recognize.mockRejectedValueOnce(new Error("Recognition failed"));
      const create = lifecycleModule.createForegroundCoordinator;
      vi.spyOn(lifecycleModule, "createForegroundCoordinator").mockImplementation((host) => {
        const coordinator = create({
          ...host,
          present:
            failure === "presentation"
              ? () => {
                  throw new Error("Presentation failed");
                }
              : host.present,
        });
        if (failure === "acceptance")
          vi.spyOn(coordinator, "accept").mockRejectedValueOnce(new Error("Acceptance failed"));
        return coordinator;
      });
      const session = createExtensionSession(h.api, h.context);
      try {
        await bounded(session.trigger("manual"));
        const accept = h.commands.get("openaiNextEdit.acceptSuggestion")!;
        if (failure === "acceptance") {
          expect(await accept()).toBe(false);
          expect(h.document.text).toBe("alpha beta");
          await h.commands.get("openaiNextEdit.dismissSuggestion")!();
        } else if (failure === "follower recognition") {
          expect(await accept()).toBe(true);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(await accept()).toBe(false);
        }
        await bounded(session.trigger("automatic"));
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        session.dispose();
      }
    },
  );

  it("declines coordinator work without a session trigger or with a different snapshot", async () => {
    const h = setup();
    let orphan!: () => Promise<void>;
    const generate = vi.spyOn(edits, "generateNextEdits");
    const create = lifecycleModule.createForegroundCoordinator;
    vi.spyOn(lifecycleModule, "createForegroundCoordinator").mockImplementation((host) => {
      const coordinator = create({
        ...host,
        request: (intent, snapshot, signal) =>
          host.request(intent, { ...snapshot, version: snapshot.version + 1 }, signal),
      });
      orphan = () => coordinator.trigger("automatic");
      return coordinator;
    });
    const session = createExtensionSession(h.api, h.context);
    try {
      await orphan();
      await session.trigger("manual");
      expect(generate).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  it("ignores a superseded stream when a new document request is active", async () => {
    const h = setup();
    h.document.text = "alpha beta";
    const cursor = { line: 0, character: 5 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const fragments: ((delta: string) => void)[] = [];
    const finishes: ((result: providerModule.ProviderOutcome) => void)[] = [];
    let enteredSecond!: () => void, enteredFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      enteredFirst = resolve;
    });
    const secondStarted = new Promise<void>((resolve) => {
      enteredSecond = resolve;
    });
    const request = vi.fn<providerModule.ModelProvider["request"]>(
      (_prompt, _signal, _observer, onDelta) => {
        if (!onDelta) throw new Error("Expected streamed next-edit request");
        fragments.push(onDelta);
        (fragments.length === 1 ? enteredFirst : enteredSecond)();
        return new Promise((resolve) => {
          finishes.push(resolve);
        });
      },
    );
    vi.spyOn(providerModule, "createModelProvider").mockReturnValue({ request, dispose: vi.fn() });
    const session = createExtensionSession(h.api, h.context);
    try {
      const old = session.trigger("manual");
      await bounded(firstStarted);
      h.document.text = "alpha beta!";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 10, rangeLength: 0, text: "!" }],
      });
      await bounded(old);
      const current = session.trigger("manual");
      await bounded(secondStarted);
      const next = { kind: "edit", anchor: "beta", occurrence: 0, replacement: "BETA" };
      fragments[1]!(`{"edits":[${JSON.stringify(next)}`);
      await bounded(current);
      fragments[0]!(
        '{"edits":[{"kind":"edit","anchor":"missing","occurrence":0,"replacement":"x"}',
      );
      finishes[0]!({ status: "completed", text: '{"edits":[]}' });
      expect(
        await bounded(Promise.resolve(h.commands.get("openaiNextEdit.acceptSuggestion")!())),
      ).toBe(true);
      finishes[1]!({ status: "completed", text: JSON.stringify({ edits: [next] }) });
      expect(h.document.text).toBe("alpha BETA!");
    } finally {
      session.dispose();
    }
  });

  it("discards a sequence when a different preview is accepted on the same snapshot", async () => {
    const h = setup();
    h.document.text = "alpha beta";
    const cursor = { line: 0, character: 5 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const first = { kind: "edit", anchor: "alpha", occurrence: 0, replacement: "ALPHA" };
    const second = { kind: "edit", anchor: "ALPHA beta", occurrence: 0, replacement: "ALPHA BETA" };
    let emit!: (delta: string) => void, finish!: (result: providerModule.ProviderOutcome) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const request = vi.fn<providerModule.ModelProvider["request"]>(
      (_prompt, _signal, _observer, onDelta) => {
        if (!onDelta) throw new Error("Expected streamed next-edit request");
        emit = onDelta;
        entered();
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    vi.spyOn(providerModule, "createModelProvider").mockReturnValue({ request, dispose: vi.fn() });
    const session = createExtensionSession(h.api, h.context);
    try {
      const work = session.trigger("manual");
      await bounded(started);
      emit(`{"edits":[${JSON.stringify(first)}`);
      await bounded(work);
      expect(session.publish(session.snapshot()!, { start: 6, end: 10, text: "BETA" })).toBe(true);
      expect(
        await bounded(Promise.resolve(h.commands.get("openaiNextEdit.acceptSuggestion")!())),
      ).toBe(true);
      emit(`,${JSON.stringify(second)}`);
      finish({ status: "completed", text: JSON.stringify({ edits: [first, second] }) });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(
        await bounded(Promise.resolve(h.commands.get("openaiNextEdit.acceptSuggestion")!())),
      ).toBe(false);
      expect(h.document.text).toBe("alpha BETA");
    } finally {
      session.dispose();
    }
  });

  it("publishes streamed next edits before completion and accepts them against successive documents", async () => {
    const h = setup();
    h.document.text = "alpha beta";
    const cursor = { line: 0, character: 5 };
    h.editor.selection = { active: cursor, start: { line: 0, character: 0 }, end: cursor };
    const first = { kind: "edit", anchor: "alpha", occurrence: 0, replacement: "ALPHA" };
    const second = { kind: "edit", anchor: "ALPHA beta", occurrence: 0, replacement: "ALPHA BETA" };
    let emit!: (delta: string) => void;
    let finish!: (result: { status: "completed"; text: string }) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const request = vi.fn<providerModule.ModelProvider["request"]>(
      (_prompt, _signal, _observe, onDelta) => {
        if (!onDelta) throw new Error("Expected streamed next-edit request");
        emit = onDelta;
        entered();
        return new Promise<{ status: "completed"; text: string }>((resolve) => {
          finish = resolve;
        });
      },
    );
    vi.spyOn(providerModule, "createModelProvider").mockReturnValue({ request, dispose: vi.fn() });
    const session = createExtensionSession(h.api, h.context);
    try {
      const work = h.commands.get("openaiNextEdit.requestSuggestion")!();
      await bounded(started);
      emit(`{"edits":[${JSON.stringify(first)}`);
      await bounded(Promise.resolve(work));
      expect(
        h.editProvider.provideInlineCompletionItems(
          h.document,
          cursor,
          {},
          { isCancellationRequested: false },
        ),
      ).toHaveLength(1);
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      expect(h.document.text).toBe("ALPHA beta");
      await session.trigger("automatic");
      expect(request).toHaveBeenCalledOnce();
      emit(`,${JSON.stringify(second)}`);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      expect(h.document.text).toBe("ALPHA BETA");
      finish({ status: "completed", text: JSON.stringify({ edits: [first, second] }) });
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
    }
  });

  it("reports document changes that cancel a stream after its first edit is accepted", async () => {
    const h = setup();
    h.document.text = "alpha beta";
    const cursor = { line: 0, character: 5 };
    h.editor.selection = { active: cursor, start: { line: 0, character: 0 }, end: cursor };
    const first = { kind: "edit", anchor: "alpha", occurrence: 0, replacement: "ALPHA" };
    let emit!: (delta: string) => void;
    let finish!: (result: { status: "completed"; text: string }) => void;
    let entered!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {
      entered = resolve;
    });
    const request = vi.fn<providerModule.ModelProvider["request"]>(
      (_prompt, signal, _observe, onDelta) => {
        if (!onDelta || !signal) throw new Error("Expected streamed next-edit request and signal");
        emit = onDelta;
        entered(signal);
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    vi.spyOn(providerModule, "createModelProvider").mockReturnValue({ request, dispose: vi.fn() });
    const events: SessionObservation[] = [];
    const session = createExtensionSession(h.api, h.context, {
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      const work = h.commands.get("openaiNextEdit.requestSuggestion")!();
      const signal = await bounded(started);
      emit(`{"edits":[${JSON.stringify(first)}`);
      await bounded(Promise.resolve(work));
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      expect(h.document.text).toBe("ALPHA beta");
      const requestId = events.find((event) => event.stage === "eligibility")!.requestId;
      h.document.text = "ALPHA( beta";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 5, rangeLength: 0, text: "(" }],
      });
      expect(signal.aborted).toBe(true);
      finish({ status: "completed", text: JSON.stringify({ edits: [first] }) });
      const invalidations = events.filter(
        (event) => event.stage === "invalidation" && event.requestId === requestId,
      );
      expect(invalidations).toEqual([
        expect.objectContaining({ reason: "cancelled", cause: "document-change" }),
      ]);
      expect(
        h.appendOutputLine.mock.calls
          .map(([line]) => line)
          .filter((line) => line.includes(`request=${requestId} stage=invalidation`)),
      ).toEqual([expect.stringMatching(/\bcause=document-change\b/)]);
    } finally {
      session.dispose();
    }
  });

  it.each([
    "dismissal",
    "typing",
    "stale",
    "provider failure",
    "failure after acceptance",
    "cursor changes after acceptance",
    "editor disappears during acceptance",
    "invalid follower",
    "suppressed follower",
  ] as const)("discards streamed steps after %s", async (reason) => {
    const h = setup();
    h.document.text = "alpha beta";
    const cursor = { line: 0, character: 5 };
    h.editor.selection = { active: cursor, start: { line: 0, character: 0 }, end: cursor };
    const first = { kind: "edit", anchor: "alpha", occurrence: 0, replacement: "ALPHA" };
    const second = {
      kind: "edit",
      anchor: "ALPHA beta",
      occurrence: 0,
      replacement: "ALPHA BETA",
    };
    let emit!: (delta: string) => void;
    let finish!: (result: providerModule.ProviderOutcome) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const request = vi.fn<providerModule.ModelProvider["request"]>(
      (_prompt, _signal, _observe, onDelta) => {
        if (!onDelta) throw new Error("Expected streamed next-edit request");
        emit = onDelta;
        entered();
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    vi.spyOn(providerModule, "createModelProvider").mockReturnValue({
      request,
      dispose: vi.fn(),
    });
    const session = createExtensionSession(h.api, h.context);
    try {
      const work = h.commands.get("openaiNextEdit.requestSuggestion")!();
      await bounded(started);
      emit(`{"edits":[${JSON.stringify(first)}`);
      await bounded(Promise.resolve(work));
      if (
        reason === "failure after acceptance" ||
        reason === "cursor changes after acceptance" ||
        reason === "editor disappears during acceptance" ||
        reason === "invalid follower" ||
        reason === "suppressed follower"
      ) {
        if (reason === "editor disappears during acceptance") {
          const edit = h.editor.edit;
          h.editor.edit = async (callback) => {
            const result = await edit(callback);
            h.api.window.activeTextEditor = undefined;
            return result;
          };
        }
        const accepted = await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        if (reason !== "editor disappears during acceptance") expect(accepted).toBe(true);
        if (reason === "cursor changes after acceptance") {
          const moved = { line: 0, character: 0 };
          h.editor.selection = { active: moved, start: moved, end: moved };
        }
        const follower =
          reason === "invalid follower"
            ? { ...second, anchor: "missing" }
            : reason === "suppressed follower"
              ? { ...second, replacement: second.anchor }
              : second;
        emit(`,${JSON.stringify(follower)}`);
        await Promise.resolve();
        finish(
          reason === "failure after acceptance"
            ? { status: "transport_error" }
            : { status: "completed", text: JSON.stringify({ edits: [first, follower] }) },
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
        expect(h.document.text).toBe("ALPHA beta");
        return;
      }
      if (reason === "dismissal") {
        const [item] = h.editProvider.provideInlineCompletionItems(
          h.document,
          cursor,
          {},
          { isCancellationRequested: false },
        );
        await h.commands.get("openaiNextEdit.dismissSuggestion")!();
        expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
          "editor.action.inlineSuggest.hide",
        );
        h.commands.get(item.command.command)!(...item.command.arguments);
      } else if (reason === "typing" || reason === "stale") {
        h.document.text = "alpha beta!";
        h.document.version++;
        if (reason === "typing")
          h.changes.fire({
            document: h.document,
            contentChanges: [{ rangeOffset: 10, rangeLength: 0, text: "!" }],
          });
      } else {
        finish({ status: "transport_error" });
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      emit(`,${JSON.stringify(second)}`);
      if (reason !== "provider failure")
        finish({ status: "completed", text: JSON.stringify({ edits: [first, second] }) });
      await Promise.resolve();
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
      expect(h.document.text).toBe(
        reason === "typing" || reason === "stale" ? "alpha beta!" : "alpha beta",
      );
    } finally {
      session.dispose();
    }
  });

  it.each([
    ["\n", false],
    ["\r\n", false],
    ["\r\n", true],
  ] as const)(
    "records native replacement acceptance with %j line endings and editor moved: %s",
    async (eol, moved) => {
      const h = setup();
      h.document.text = "old";
      Object.assign(h.document, { eol: eol === "\r\n" ? 2 : 1 });
      const cursor = { line: 0, character: 0 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
      const session = createExtensionSession(h.api, h.context, {
        request: async () => ({ start: 0, end: 3, text: "new\nline", postApplyCursor: 5 }),
      });
      try {
        await session.trigger("manual");
        const [item] = h.editProvider.provideInlineCompletionItems(
          h.document,
          cursor,
          {},
          { isCancellationRequested: false },
        );
        expect(item).toMatchObject({ insertText: "new\nline", isInlineEdit: true });
        h.document.text = `new${eol}line`;
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 0, rangeLength: 3, text: h.document.text }],
        });
        if (moved) {
          const target = h.document.positionAt(6);
          h.editor.selection = { active: target, start: target, end: target };
          h.selection.fire({ textEditor: h.editor });
        }
        h.commands.get(item.command.command)!(...item.command.arguments);
        expect(classify).toHaveBeenCalledOnce();
        expect(classify.mock.results[0].value).toBe(true);
        expect(h.editor.selection.active).toEqual(h.document.positionAt(eol === "\r\n" ? 6 : 5));
      } finally {
        session.dispose();
        classify.mockRestore();
      }
    },
  );

  it("does not classify a native edit when its acceptance token was withheld", async () => {
    const h = setup();
    h.document.text = "old";
    const cursor = { line: 0, character: 0 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const createAcceptance = acceptanceModule.createAcceptanceController;
    const observePreview = vi.fn(() => undefined);
    const controller = vi
      .spyOn(acceptanceModule, "createAcceptanceController")
      .mockImplementation((host) => ({ ...createAcceptance(host), observePreview }));
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 0, end: 3, text: "new" }),
    });
    try {
      await session.trigger("manual");
      expect(observePreview).toHaveBeenCalledOnce();
      const [item] = h.editProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "new";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 3, text: "new" }],
      });
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(classify).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      classify.mockRestore();
      controller.mockRestore();
    }
  });

  it("does not request without workspace folders", async () => {
    const h = setup();
    h.api.workspace.workspaceFolders = undefined;
    const request = vi.fn();
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  it("abandons selection lookup when focus changes during history eligibility", async () => {
    const f = recentFixture();
    f.h.document.text = "a\nnext";
    const origin = { line: 0, character: 1 };
    f.h.editor.selection = { active: origin, start: origin, end: origin };
    let markDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
      .mockImplementationOnce(async () => {
        markDispatched();
        return { start: 3, end: 7, text: "later" };
      });
    const observeDiagnostic = vi.fn();
    const session = createExtensionSession(f.h.api, f.h.context, { request, observeDiagnostic });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    try {
      const before = f.openRelated.text;
      f.openRelated.text += " ";
      f.openRelated.version++;
      f.h.changes.fire({
        document: f.openRelated,
        contentChanges: [{ rangeOffset: before.length, rangeLength: 0, text: " " }],
      });
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.h.closed.fire(f.openRelated);
      await session.trigger("manual");
      await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await bounded(dispatched);
      await new Promise<void>((resolve) => setImmediate(resolve));
      vi.mocked(gitContext.getGitContextState).mockImplementation(async (uri) => {
        if (uri === f.related.toString()) {
          entered();
          await gate;
        }
        return "existing";
      });
      const cursor = { line: 1, character: 0 };
      f.h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const lookup = f.h.selection.fire({ textEditor: f.h.editor });
      await bounded(started);
      f.h.api.window.state = { focused: false, active: false };
      f.h.windowState.fire({ focused: false });
      release();
      await Promise.all(lookup);
      expect(request).toHaveBeenCalledTimes(2);
      expect(observeDiagnostic).not.toHaveBeenCalledWith(
        expect.objectContaining({
          scopeKind: "automatic",
          stage: "anticipation",
          reason: "reused",
        }),
      );
      expect(f.h.document.text).toBe("a!\nnext");
    } finally {
      release();
      session.dispose();
      f.cleanup();
    }
  });

  it.each(["editor closes", "history lookup aborts"] as const)(
    "does not dispatch speculation when %s during preparation",
    async (scenario) => {
      const f = recentFixture();
      f.h.document.text = "a\nnext";
      const cursor = { line: 0, character: 1 };
      f.h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const request = vi.fn().mockResolvedValue({ start: 1, end: 1, text: "!" });
      let finished!: () => void, entered!: () => void, release!: () => void;
      const done = new Promise<void>((resolve) => {
        finished = resolve;
      });
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const create = anticipationModule.createAnticipationCoordinator;
      vi.spyOn(anticipationModule, "createAnticipationCoordinator").mockImplementation((host) =>
        create({
          ...host,
          prepare: async (target, signal) => {
            if (scenario === "editor closes") f.h.api.window.activeTextEditor = undefined;
            try {
              return await host.prepare(target, signal);
            } finally {
              finished();
            }
          },
        }),
      );
      const session = createExtensionSession(f.h.api, f.h.context, { request });
      try {
        const before = f.openRelated.text;
        f.openRelated.text += " ";
        f.openRelated.version++;
        f.h.changes.fire({
          document: f.openRelated,
          contentChanges: [{ rangeOffset: before.length, rangeLength: 0, text: " " }],
        });
        f.docs.splice(f.docs.indexOf(f.openRelated), 1);
        f.h.closed.fire(f.openRelated);
        await session.trigger("manual");
        if (scenario === "history lookup aborts") {
          vi.mocked(gitContext.getGitContextState).mockImplementation(async (uri) => {
            if (uri === f.related.toString()) {
              entered();
              await gate;
            }
            return "existing";
          });
        }
        await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
        if (scenario === "history lookup aborts") {
          await started;
          f.h.api.window.state = { focused: false, active: false };
          f.h.windowState.fire({ focused: false });
          release();
        }
        await done;
        expect(request).toHaveBeenCalledOnce();
      } finally {
        release();
        session.dispose();
        f.cleanup();
      }
    },
  );

  it("does not dispatch with history captured before a later edit", async () => {
    const h = setup();
    let earlier: unknown;
    const create = lifecycleModule.createForegroundCoordinator;
    vi.spyOn(lifecycleModule, "createForegroundCoordinator").mockImplementation((host) =>
      create({
        ...host,
        history: async (snapshot, signal) => {
          const current = await host.history(snapshot, signal);
          if (earlier === undefined) {
            earlier = current;
            return current;
          }
          return earlier;
        },
      }),
    );
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      expect(request).toHaveBeenCalledOnce();
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      await session.trigger("manual");
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
    }
  });

  it("adopts a native edit navigation selection without losing the preview", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 },
      target = { line: 0, character: 0 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 0, end: 1, text: "A" }),
    });
    try {
      await session.trigger("manual");
      h.editor.selection = { active: target, start: target, end: target };
      await Promise.all(h.selection.fire({ textEditor: h.editor, kind: undefined }));
      expect(
        h.editProvider.provideInlineCompletionItems(
          h.document,
          target,
          {},
          { isCancellationRequested: false },
        ),
      ).toHaveLength(1);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("A😀bc");
    } finally {
      session.dispose();
    }
  });

  it("preserves the active preview when another editor selection changes", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    try {
      await session.trigger("manual");
      h.selection.fire({ textEditor: { ...h.editor } });
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      expect(items).toHaveLength(1);
    } finally {
      session.dispose();
    }
  });

  it("does not advertise an inline item canceled during native handoff", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    try {
      await session.trigger("manual");
      let checks = 0;
      const cancellation = {
        get isCancellationRequested() {
          return ++checks >= 3;
        },
      };
      expect(
        h.inlineProvider.provideInlineCompletionItems(h.document, cursor, {}, cancellation),
      ).toEqual([]);
      expect(checks).toBeGreaterThanOrEqual(3);
    } finally {
      session.dispose();
    }
  });

  it("does not publish a failed request and recovers for the next request", async () => {
    const h = setup();
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ start: 3, end: 3, text: "ok" });
    const session = createExtensionSession(h.api, h.context, { request });
    await session.trigger("manual");
    expect(h.api.commands.executeCommand).not.toHaveBeenCalledWith(
      "editor.action.inlineSuggest.trigger",
    );
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    await session.trigger("manual");
    expect(request).toHaveBeenCalledTimes(2);
    expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
      "editor.action.inlineSuggest.trigger",
    );
    session.dispose();
  });

  it("applies a suggestion once through the accept command and tracks the resulting version", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "next" }),
    });
    await session.trigger("manual");
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀nextbc");
    expect(h.document.version).toBe(2);
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.version).toBe(2);
    session.dispose();
  });

  it("suppresses delayed automatic requests after disposal", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "changed";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 5, text: "changed" }],
      });
      session.dispose();
      await vi.advanceTimersByTimeAsync(300);
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("invalidates an in-flight request on configuration change and on disposal", async () => {
    for (const action of ["configuration", "dispose"] as const) {
      const h = setup();
      let entered!: (signal: AbortSignal) => void;
      let resolve!: (edit: undefined) => void;
      const started = new Promise<AbortSignal>((done) => {
        entered = done;
      });
      const session = createExtensionSession(h.api, h.context, {
        request: (_snapshot, signal) => {
          entered(signal);
          return new Promise<undefined>((done) => {
            resolve = done;
          });
        },
      });
      const work = session.trigger("manual");
      const signal = await started;
      if (action === "configuration") h.configuration.fire({ affectsConfiguration: () => true });
      else session.dispose();
      expect(signal.aborted).toBe(true);
      resolve(undefined);
      await work;
      session.dispose();
    }
  });

  it("acknowledges a native insertion only after the matching document change", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "next" }),
    });
    await session.trigger("manual");
    const [item] = h.inlineProvider.provideInlineCompletionItems(
      h.document,
      position,
      {},
      { isCancellationRequested: false },
    );
    expect(item.command.arguments).toHaveLength(1);
    h.document.text = "a😀nextbc";
    h.document.version++;
    h.changes.fire({
      document: h.document,
      contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "next" }],
    });
    const after = { line: 0, character: 7 };
    h.editor.selection = { active: after, start: after, end: after };
    h.selection.fire({ textEditor: h.editor });
    h.commands.get(item.command.command)!(...item.command.arguments);
    expect(h.api.commands.executeCommand).toHaveBeenCalledWith("editor.action.inlineSuggest.hide");
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀nextbc");
    expect(h.document.version).toBe(2);
    session.dispose();
  });

  it("rejects a stale suggestion when the editor changes before accepting", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "next" }),
    });
    await session.trigger("manual");
    h.document.version++;
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀bc");
    session.dispose();
  });

  it("previews a nonlocal edit and clears it when dismissed", async () => {
    const h = setup();
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 0, end: 1, text: "A" }),
    });
    await session.trigger("manual");
    const items = () =>
      h.editProvider.provideInlineCompletionItems(
        h.document,
        h.editor.selection.active,
        {},
        { isCancellationRequested: false },
      );
    expect(items()).toHaveLength(1);
    await h.commands.get("openaiNextEdit.dismissSuggestion")!();
    expect(items()).toEqual([]);
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀bc");
    session.dispose();
  });

  it("coalesces a burst of document events into one automatic request", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "a😀bcd";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 5, rangeLength: 0, text: "d" }],
      });
      h.document.text = "a😀bcde";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 6, rangeLength: 0, text: "e" }],
      });
      await vi.advanceTimersByTimeAsync(299);
      expect(request).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0][0]).toMatchObject({ text: "a😀bcde", version: 3 });
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("re-triggers after leaving a suggestion only when configured and after its delay", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.settings.retriggerOnContextExit = true;
    h.settings.contextExitDelayMs = 50;
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 3, end: 3, text: "x" })
      .mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      const next = { line: 0, character: 4 };
      h.editor.selection = { active: next, start: next, end: next };
      h.selection.fire({ textEditor: h.editor });
      await vi.advanceTimersByTimeAsync(49);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1][0].cursor).toBe(4);
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      const eligibility = entries.filter(
        (entry: { stage: string }) => entry.stage === "eligibility",
      );
      expect(eligibility).toHaveLength(2);
      expect(eligibility[1].requestId).not.toBe(eligibility[0].requestId);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("does not dispatch after an anticipation observer invalidates the request", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi.fn<providerModule.ModelProvider["request"]>();
    vi.spyOn(providerModule, "createModelProvider").mockReturnValue({ request, dispose: vi.fn() });
    let invalidated = false;
    const session = createExtensionSession(h.api, h.context, {
      observeDiagnostic: (event) => {
        if (event.stage === "anticipation" && event.reason === "cache-miss") {
          invalidated = true;
          const moved = { line: 0, character: 4 };
          h.editor.selection = { active: moved, start: moved, end: moved };
          h.selection.fire({ textEditor: h.editor });
        }
      },
    });
    try {
      await bounded(session.trigger("automatic"));
      expect(invalidated).toBe(true);
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  it("owns a streamed context-exit retrigger and permits later automatic work after dismissal", async () => {
    const h = setup();
    h.settings.retriggerOnContextExit = true;
    h.settings.contextExitDelayMs = 50;
    h.document.text = "alpha beta";
    const cursor = { line: 0, character: 5 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const next = { kind: "edit", anchor: "beta", occurrence: 0, replacement: "BETA" };
    let emit!: (delta: string) => void, finish!: (result: providerModule.ProviderOutcome) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const request = vi
      .fn<providerModule.ModelProvider["request"]>()
      .mockImplementationOnce((_prompt, _signal, _observer, onDelta) => {
        if (!onDelta) throw new Error("Expected streamed next-edit request");
        emit = onDelta;
        entered();
        return new Promise((resolve) => {
          finish = resolve;
        });
      })
      .mockResolvedValue({ status: "completed", text: '{"edits":[]}' });
    vi.spyOn(providerModule, "createModelProvider").mockReturnValue({ request, dispose: vi.fn() });
    const session = createExtensionSession(h.api, h.context);
    try {
      h.document.text = "alpha beta!";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 10, rangeLength: 0, text: "!" }],
      });
      expect(session.publish(session.snapshot()!, { start: 5, end: 5, text: "!" })).toBe(true);
      const moved = { line: 0, character: 6 };
      h.editor.selection = { active: moved, start: moved, end: moved };
      await Promise.all(h.selection.fire({ textEditor: h.editor }));
      await bounded(started);
      expect(request).toHaveBeenCalledTimes(1);
      emit(`{"edits":[${JSON.stringify(next)}`);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(
        h.editProvider.provideInlineCompletionItems(
          h.document,
          moved,
          {},
          { isCancellationRequested: false },
        ),
      ).toHaveLength(1);
      await h.commands.get("openaiNextEdit.dismissSuggestion")!();
      finish({ status: "completed", text: JSON.stringify({ edits: [next] }) });
      await session.trigger("automatic");
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      session.dispose();
    }
  });

  it("invalidates a suggestion on document close or active-editor change", async () => {
    for (const eventName of ["closed", "active"] as const) {
      const h = setup();
      const position = { line: 0, character: 3 };
      h.editor.selection = { active: position, start: position, end: position };
      const session = createExtensionSession(h.api, h.context, {
        request: async () => ({ start: 3, end: 3, text: "x" }),
      });
      await session.trigger("manual");
      h[eventName].fire(eventName === "closed" ? h.document : h.editor);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a😀bc");
      session.dispose();
    }
  });

  it.each(["unset", false] as const)(
    "requests a single follow-up after acceptance with the retired setting %s",
    async (legacySetting) => {
      const h = setup();
      if (legacySetting === false) h.settings.anticipation = legacySetting;
      h.document.text = "a\nnext";
      const position = { line: 0, character: 1 };
      h.editor.selection = { active: position, start: position, end: position };
      let enter!: () => void;
      const entered = new Promise<void>((done) => {
        enter = done;
      });
      const request = vi
        .fn()
        .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
        .mockImplementationOnce(async () => {
          enter();
          return { start: 3, end: 7, text: "later" };
        });
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        await session.trigger("manual");
        expect(request).toHaveBeenCalledOnce();
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        await bounded(entered);
        expect(h.document.text).toBe("a!\nnext");
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[1]?.[0]).toMatchObject({
          text: "a!\nnext",
          cursor: 3,
          selection: { start: 3, end: 3 },
        });
      } finally {
        session.dispose();
      }
    },
  );

  function pendingFollowUpRequest() {
    let entered!: (signal: AbortSignal) => void;
    let resolve!: (edit: { start: number; end: number; text: string }) => void;
    const started = new Promise<AbortSignal>((done) => {
      entered = done;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
      .mockImplementationOnce((_snapshot, signal) => {
        entered(signal);
        return new Promise((done) => {
          resolve = done;
        });
      });
    return {
      request,
      started,
      resolveFollowUp: (text = "stale") => resolve?.({ start: 3, end: 7, text }),
    };
  }

  it.each([
    ["disable", "enable"],
    ["snooze", "resume"],
  ] as const)(
    "cancels a pending follow-up on %s and requests a fresh edit after %s",
    async (stop, start) => {
      const h = setup();
      h.document.text = "a\nnext";
      const origin = { line: 0, character: 1 };
      h.editor.selection = { active: origin, start: origin, end: origin };
      const configuration = h.api.workspace.getConfiguration;
      h.api.workspace.getConfiguration = (...args) => ({
        ...configuration(...args),
        update: async (key, value) => {
          h.settings[key] = value;
        },
      });
      const state = new Map<string, unknown>();
      h.context.workspaceState = {
        ...h.context.workspaceState,
        get: (key: string) => state.get(key),
        update: async (key, value) => {
          state.set(key, value);
        },
      } as VSCode.Memento;
      h.api.window.showQuickPick = vi
        .fn()
        .mockImplementation(async (items: { action: string }[]) =>
          items.find(({ action }) => action === "15"),
        );
      const { request, started, resolveFollowUp } = pendingFollowUpRequest();
      request.mockResolvedValue({ start: 3, end: 7, text: "fresh" });
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        const signal = await bounded(started);
        expect(signal.aborted).toBe(false);
        await h.commands.get(`openaiNextEdit.${stop}`)!();
        expect(signal.aborted).toBe(true);
        resolveFollowUp();

        const target = { line: 1, character: 0 };
        h.editor.selection = { active: target, start: target, end: target };
        await Promise.all(h.selection.fire({ textEditor: h.editor }));
        await session.trigger("automatic");
        await h.commands.get("openaiNextEdit.requestSuggestion")!();
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
        expect(request).toHaveBeenCalledTimes(2);
        expect(h.document.text).toBe("a!\nnext");

        await h.commands.get(`openaiNextEdit.${start}`)!();
        await session.trigger("automatic");
        expect(request).toHaveBeenCalledTimes(3);
        expect(request.mock.calls[2]?.[0]).toMatchObject({ text: "a!\nnext", cursor: 3 });
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("a!\nfresh");
      } finally {
        resolveFollowUp();
        session.dispose();
      }
    },
  );

  it.each([
    ["the pending target", 1],
    ["an unrelated line", 2],
  ] as const)(
    "skips speculative context lookup on blank-line selection of %s and makes a foreground request",
    async (_description, line) => {
      const h = setup();
      h.settings.intelliSenseShortlist = false;
      h.document.text = "a\n  \n  \nlast";
      const origin = { line: 0, character: 1 };
      h.editor.selection = { active: origin, start: origin, end: origin };
      const { request, started, resolveFollowUp } = pendingFollowUpRequest();
      let markForegroundDispatched!: () => void;
      const foregroundDispatched = new Promise<void>((resolve) => {
        markForegroundDispatched = resolve;
      });
      request.mockImplementation(async () => {
        markForegroundDispatched();
        return undefined;
      });
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        const signal = await bounded(started);
        expect(signal.aborted).toBe(false);
        const predictedPosition = h.document.positionAt(request.mock.calls[1]![0].cursor);
        expect(predictedPosition.line).toBe(1);
        const collect = vi.spyOn(contextModule, "collectContext");
        const cursor = { line, character: 0 };
        h.editor.selection = { active: cursor, start: cursor, end: cursor };
        await Promise.all(h.selection.fire({ textEditor: h.editor }));
        expect(signal.aborted).toBe(true);
        expect(collect).not.toHaveBeenCalled();
        expect(request).toHaveBeenCalledTimes(2);

        await bounded(foregroundDispatched);
        expect(request).toHaveBeenCalledTimes(3);
        expect(request.mock.calls[2]?.[0]).toMatchObject({
          text: "a!\n  \n  \nlast",
          cursor: h.document.offsetAt(cursor),
        });
        expect(h.document.text).toBe("a!\n  \n  \nlast");
      } finally {
        resolveFollowUp();
        session.dispose();
      }
    },
  );

  it.each([
    ["reused", "later"],
    ["stale", "next"],
    ["cache-miss", "next"],
  ] as const)(
    "handles a %s prediction lookup after selection moves to its target",
    async (outcome, expected) => {
      const h = setup();
      h.document.text = "a\nnext";
      const origin = { line: 0, character: 1 };
      h.editor.selection = { active: origin, start: origin, end: origin };
      const { request, started, resolveFollowUp } = pendingFollowUpRequest();
      const observeDiagnostic = vi.fn();
      const session = createExtensionSession(h.api, h.context, { request, observeDiagnostic });
      let releaseLookup!: () => void;
      const lookupGate = new Promise<void>((resolve) => {
        releaseLookup = resolve;
      });
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        const signal = await bounded(started);
        let markLookupEntered!: () => void;
        const lookupEntered = new Promise<void>((resolve) => {
          markLookupEntered = resolve;
        });
        const collect = contextModule.collectContext;
        vi.spyOn(contextModule, "collectContext").mockImplementationOnce(async (...args) => {
          markLookupEntered();
          await lookupGate;
          return collect(...args);
        });
        const target = { line: 1, character: 0 };
        h.editor.selection = { active: target, start: target, end: target };
        const lookup = h.selection.fire({ textEditor: h.editor });
        expect(signal.aborted).toBe(false);
        await bounded(lookupEntered);
        if (outcome === "stale") {
          const cursor = { line: 1, character: 1 };
          h.editor.selection = { active: cursor, start: cursor, end: cursor };
          await Promise.all(h.selection.fire({ textEditor: h.editor }));
          expect(signal.aborted).toBe(true);
        }
        if (outcome !== "cache-miss") {
          resolveFollowUp("later");
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        releaseLookup();
        await Promise.all(lookup);
        const anticipation = expect.objectContaining({
          scopeKind: "automatic",
          stage: "anticipation",
        });
        if (outcome === "stale") {
          expect(observeDiagnostic).not.toHaveBeenCalledWith(anticipation);
        } else {
          expect(observeDiagnostic).toHaveBeenCalledWith(
            expect.objectContaining({
              scopeKind: "automatic",
              stage: "anticipation",
              reason: outcome,
            }),
          );
        }
        if (outcome === "cache-miss") {
          expect(signal.aborted).toBe(true);
          resolveFollowUp("later");
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(request).toHaveBeenCalledTimes(2);
        expect(h.document.text).toBe("a!\nnext");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe(`a!\n${expected}`);
      } finally {
        releaseLookup();
        resolveFollowUp();
        session.dispose();
      }
    },
  );

  it("passes an immutable workspace snapshot to the request callback", async () => {
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    await session.trigger("manual");
    const captured = request.mock.calls[0][0];
    expect(Object.isFrozen(captured)).toBe(true);
    expect(captured).toMatchObject({
      workspace: pathToFileURL(process.cwd()).toString(),
      text: "a😀bc",
      version: 1,
      cursor: 3,
    });
    h.document.text = "changed";
    expect(captured.text).toBe("a😀bc");
    session.dispose();
  });

  it.each([
    ["const value = ;\n", 15, "const value = ;", "const value = 42;", true],
    ["const value = ;\n", 15, "const value = ;", "const value = 42 + * 2;", false],
    ["const old = 1;\nconst value = 2;\n", 31, "const old = 1;", "const old = 1 + * 2;", false],
  ])(
    "validates a structured cursor edit against the resulting document",
    async (text, cursor, anchor, replacement, visible) => {
      const h = setup();
      h.document.text = text;
      const position = h.document.positionAt(cursor);
      h.editor.selection = { active: position, start: position, end: position };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [
                    {
                      type: "output_text",
                      text: JSON.stringify({ edit: { anchor, occurrence: 0, replacement } }),
                    },
                  ],
                },
              ],
            }),
          ),
        ),
      );
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger("automatic");
        expect(comparison).toHaveBeenCalledOnce();
        await comparison.mock.results[0]!.value;
        const items = await h.inlineProvider.provideInlineCompletionItems(
          h.document,
          position,
          {},
          { isCancellationRequested: false },
        );
        const edits = h.editProvider.provideInlineCompletionItems(
          h.document,
          position,
          {},
          { isCancellationRequested: false },
        );
        expect(items.length + edits.length).toBe(visible ? 1 : 0);
      } finally {
        session.dispose();
        comparison.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  it("accepts a cursor edit that changes one emoji without splitting its surrogate pair", async () => {
    const h = setup();
    h.document.text = 'const face = "😀";';
    const position = h.document.positionAt(h.document.text.length);
    h.editor.selection = { active: position, start: position, end: position };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({
                      edit: { anchor: '"😀"', occurrence: 0, replacement: '"😁"' },
                    }),
                  },
                ],
              },
            ],
          }),
        ),
      ),
    );
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("automatic");
      const [item] = h.editProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      );
      expect(item.insertText).toBe('"😁"');
      expect(item.range).toEqual({
        start: { line: 0, character: 13 },
        end: { line: 0, character: 17 },
      });
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe('const face = "😁";');
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each(["continuation", "next-edit", "automatic-next-edit"] as const)(
    "routes %s through the real provider and presents its result",
    async (route) => {
      const h = setup();
      const isContinuation = route === "continuation";
      const isAutomatic = route === "automatic-next-edit";
      h.document.text = isContinuation ? "const value = " : "old value";
      const start = isContinuation ? h.document.text.length : 0;
      const end = isContinuation ? start : 3;
      h.editor.selection = {
        start: { line: 0, character: start },
        end: { line: 0, character: end },
        active: { line: 0, character: end },
      };
      const output = isContinuation
        ? "const value = 42"
        : JSON.stringify({
            edits: [{ kind: "edit", anchor: "old", occurrence: 0, replacement: "new" }],
          });
      const fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: output }],
              },
            ],
          }),
        ),
      );
      vi.stubGlobal("fetch", fetch);
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger(isAutomatic ? "automatic" : "manual");
        expect(fetch).toHaveBeenCalledOnce();
        if (isContinuation) await comparison.mock.results[0]!.value;
        const [url, init] = fetch.mock.calls[0];
        expect(String(url)).toBe("https://api.openai.com/v1/responses");
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-key");
        expect(JSON.parse(String(init.body))).toMatchObject({
          model: providerModule.modelForRoute(isContinuation ? "continuation" : "next-edit"),
          service_tier: "fast",
        });
        if (isAutomatic) {
          const input = JSON.parse(String(init.body)).input;
          const task = JSON.parse(input[0].content.at(-1).text);
          expect(task.selection).toEqual({ start: 0, end: 3 });
        }
        if (isContinuation)
          expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
            "editor.action.inlineSuggest.trigger",
          );
        else
          expect(
            h.editProvider.provideInlineCompletionItems(
              h.document,
              h.editor.selection.active,
              {},
              { isCancellationRequested: false },
            ),
          ).toHaveLength(1);
      } finally {
        session.dispose();
        comparison.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    ["typescript", "const value = ", ";\n", "const value = 42 + * 2;", "42 + * 2", false],
    ["typescript", "const broken = ;\nconst value = ", ";\n", "const value = 42;", "42", true],
    ["plaintext", "Reply: ", "\n", "Reply: hello", "hello", true],
    ["plaintext", "echo:", "echo:", "echo:echo:echo:", "echo:", true],
  ])(
    "validates the actual %s FIM suggestion before native handoff",
    async (languageId, prefix, suffix, output, insertion, visible) => {
      const h = setup();
      h.document.languageId = languageId;
      h.document.text = prefix + suffix;
      const position = h.document.positionAt(prefix.length);
      h.editor.selection = { active: position, start: position, end: position };
      const fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: output,
                  },
                ],
              },
            ],
          }),
        ),
      );
      vi.stubGlobal("fetch", fetch);
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger("manual");
        expect(fetch).toHaveBeenCalledOnce();
        await comparison.mock.results[0]!.value;
        const items = await h.inlineProvider.provideInlineCompletionItems(
          h.document,
          position,
          {},
          { isCancellationRequested: false },
        );
        expect(items).toHaveLength(visible ? 1 : 0);
        if (visible) expect(items[0].insertText).toBe(insertion);
      } finally {
        session.dispose();
        comparison.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ] as const)(
    "uses the editor's %s setting when the FIM snapshot has only one line",
    async (eol, newline) => {
      const { h, initial, started, fetch, finishRaw, session } = delayedCompletionFixture();
      Object.assign(h.document, { eol: h.api.EndOfLine[eol] });
      try {
        const work = session.trigger("manual");
        await bounded(started);
        const request = JSON.parse(String(fetch.mock.calls[0]![1].body));
        expect(request.instructions).toContain(`Use ${eol} line endings for the insertion`);
        finishRaw(`const value = 42;${newline}const next = 43;`);
        await work;
        const [item] = h.inlineProvider.provideInlineCompletionItems(h.document, initial, {}, {});
        expect(item.insertText).toBe(`42;${newline}const next = 43;`);
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        expect(h.document.text).toBe(`const value = 42;${newline}const next = 43;`);
      } finally {
        session.dispose();
      }
    },
  );

  it("uses an ordinary FIM request when IntelliSense shortlisting is explicitly disabled", async () => {
    const h = setup();
    h.settings.intelliSenseShortlist = false;
    const { prefix, suffix, insertion, completedDocument } = shortlistFixture.disabled;
    const { languageId } = shortlistFixture;
    h.document.languageId = languageId;
    h.document.text = prefix + suffix;
    const cursor = h.document.positionAt(prefix.length);
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi.fn<providerModule.ModelProvider["request"]>().mockResolvedValue({
      status: "completed",
      text: prefix + insertion + suffix,
    });
    vi.spyOn(providerModule, "createModelProvider").mockReturnValue({ request, dispose: vi.fn() });
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const commands = vi.mocked(h.api.commands.executeCommand).mock.calls.map(([id]) => id);
      expect(commands).not.toContain("vscode.executeCompletionItemProvider");
      expect(request).toHaveBeenCalledOnce();
      expect(JSON.parse(String(request.mock.calls[0]![0].input))).toEqual({
        languageId,
        prefix: "",
        before: prefix,
        after: suffix,
        suffix: "",
      });
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      expect(h.document.text).toBe(completedDocument);
    } finally {
      session.dispose();
    }
  });

  it.each(["manual", "automatic"] as const)(
    "uses IntelliSense and Decisions by default to constrain a %s FIM suggestion at a typed fragment",
    async (kind) => {
      const { h, session, cursor, prefix, suffix, items, decisions, request } =
        intelliSenseShortlistFixture();
      const { guidedInsertion, guidedDocument } = shortlistFixture.typedFragment;
      try {
        await session.trigger(kind);
        expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
          "vscode.executeCompletionItemProvider",
          h.document.uri,
          cursor,
          undefined,
          24,
        );
        expect(decisions).toHaveBeenCalledOnce();
        expect(decisions.mock.calls[0]![0]).toBe("https://api.openai.com/v1/decisions");
        expect(request).toHaveBeenCalledOnce();
        const { input, instructions } = request.mock.calls[0]![0];
        expect(JSON.parse(String(input))).toEqual({
          languageId: shortlistFixture.languageId,
          prefix: "",
          before: prefix,
          after: suffix,
          suffix: "",
          allowedPrefixes: [guidedInsertion],
        });
        expect(instructions).toContain("must begin with one exact string from allowedPrefixes");
        expect(await items()).toEqual([expect.objectContaining({ insertText: guidedInsertion })]);
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        expect(h.document.text).toBe(guidedDocument);
      } finally {
        session.dispose();
      }
    },
  );

  it("waits for a completed guided FIM reply and discards an out-of-shortlist insertion", async () => {
    const { h, session, items, request } = intelliSenseShortlistFixture();
    const { outOfShortlistReply, unchangedDocument } = shortlistFixture.typedFragment;
    let markDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let finish!: (result: providerModule.ProviderOutcome) => void;
    request.mockImplementation(() => {
      markDispatched();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    try {
      const pending = session.trigger("manual");
      await bounded(dispatched);
      const onDelta = request.mock.calls[0]![3];
      for (const chunk of outOfShortlistReply) onDelta?.(chunk);
      expect(await items()).toEqual([]);
      expect(onDelta).toBeUndefined();
      finish({ status: "completed", text: outOfShortlistReply.join("") });
      await pending;
      expect(request).toHaveBeenCalledOnce();
      expect(await items()).toEqual([]);
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
      expect(h.document.text).toBe(unchangedDocument);
    } finally {
      session.dispose();
    }
  });

  it.each(["empty", "unavailable", "irrelevant", "low-confidence", "failed"] as const)(
    "uses unrestricted FIM when the shortlist is %s",
    async (scenario) => {
      const { h, session, prefix, suffix, lookup, decisions, request } =
        intelliSenseShortlistFixture();
      const { fallbackDocument } = shortlistFixture.typedFragment;
      if (scenario === "empty") lookup.mockResolvedValue({ items: [] });
      if (scenario === "unavailable") lookup.mockRejectedValue(new Error("no completion provider"));
      if (scenario === "irrelevant" || scenario === "low-confidence")
        decisions.mockResolvedValue(
          Response.json({
            answers: [
              {
                name: "completion",
                type: "choice",
                choice: scenario === "irrelevant" ? "none" : "candidate_0",
                confidence: scenario === "irrelevant" ? 0.7 : 0.39,
              },
            ],
          }),
        );
      if (scenario === "failed") decisions.mockResolvedValue(new Response(null, { status: 503 }));
      request.mockResolvedValue({ status: "completed", text: fallbackDocument });
      try {
        await session.trigger("manual");
        expect(lookup).toHaveBeenCalledOnce();
        expect(decisions).toHaveBeenCalledTimes(
          scenario === "empty" || scenario === "unavailable" ? 0 : 1,
        );
        expect(request).toHaveBeenCalledOnce();
        expect(JSON.parse(String(request.mock.calls[0]![0].input))).toEqual({
          languageId: shortlistFixture.languageId,
          prefix: "",
          before: prefix,
          after: suffix,
          suffix: "",
        });
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        expect(h.document.text).toBe(fallbackDocument);
      } finally {
        session.dispose();
      }
    },
  );

  it.each(["IntelliSense", "Decisions"] as const)(
    "does not dispatch FIM after %s shortlisting is invalidated",
    async (stage) => {
      const { h, session, lookup, decisions, request, items } = intelliSenseShortlistFixture();
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      let finish!: () => void;
      if (stage === "IntelliSense") {
        lookup.mockImplementation(() => {
          markEntered();
          return new Promise((resolve) => {
            finish = () => resolve({ items: shortlistFixture.typedFragment.candidates });
          });
        });
      } else {
        decisions.mockImplementation(() => {
          markEntered();
          return new Promise((resolve) => {
            finish = () => resolve(new Response(null, { status: 503 }));
          });
        });
      }
      try {
        const pending = session.trigger("manual");
        await bounded(entered);
        h.api.window.state = { focused: false, active: false };
        h.windowState.fire(h.api.window.state);
        await pending;
        finish();
        expect(decisions).toHaveBeenCalledTimes(stage === "IntelliSense" ? 0 : 1);
        expect(request).not.toHaveBeenCalled();
        expect(await items()).toEqual([]);
      } finally {
        session.dispose();
      }
    },
  );

  it("does not dispatch FIM when a shortlist diagnostic synchronously invalidates the request", async () => {
    const invalidate = vi.fn(() => {
      h.api.window.state = { focused: false, active: false };
      h.windowState.fire(h.api.window.state);
    });
    const { h, session, items, request } = intelliSenseShortlistFixture((event) => {
      if (event.stage === "intellisense-shortlist") invalidate();
    });
    try {
      await session.trigger("manual");
      expect(invalidate).toHaveBeenCalledOnce();
      expect(request).not.toHaveBeenCalled();
      expect(await items()).toEqual([]);
    } finally {
      session.dispose();
    }
  });

  it.each(["IntelliSense", "Decisions"] as const)(
    "restarts FIM from the live snapshot when typing supersedes pending %s shortlisting",
    async (stage) => {
      vi.useFakeTimers();
      const { h, session, prefix, suffix, lookup, decisions, request } =
        intelliSenseShortlistFixture();
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      let finish!: () => void;
      if (stage === "IntelliSense") {
        lookup.mockImplementationOnce(() => {
          markEntered();
          return new Promise((resolve) => {
            finish = () => resolve({ items: shortlistFixture.typedFragment.candidates });
          });
        });
      } else {
        decisions.mockImplementationOnce(() => {
          markEntered();
          return new Promise((resolve) => {
            finish = () => resolve(new Response(null, { status: 503 }));
          });
        });
      }
      try {
        const pending = session.trigger("automatic");
        await bounded(entered);
        lookup.mockResolvedValue({ items: [] });
        const before = prefix + "g";
        const cursor = h.document.positionAt(before.length);
        h.document.text = before + suffix;
        h.document.version++;
        h.editor.selection = { active: cursor, start: cursor, end: cursor };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: prefix.length, rangeLength: 0, text: "g" }],
        });
        h.selection.fire({ textEditor: h.editor });

        request.mockResolvedValue({ status: "completed", text: before + "Value" + suffix });
        finish();
        await pending;
        expect(request).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1000);
        expect(request).toHaveBeenCalledOnce();
        expect(JSON.parse(String(request.mock.calls[0]![0].input))).toMatchObject({
          before,
          after: suffix,
        });
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        expect(h.document.text).toBe(before + "Value" + suffix);
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(["editor closes", "cursor moves"] as const)(
    "does not start native collection when the %s during request startup",
    async (change) => {
      const h = setup();
      h.settings.intelliSenseShortlist = true;
      h.document.languageId = shortlistFixture.languageId;
      h.document.text = shortlistFixture.invalidatedDuringStartup.source;
      const cursor = h.document.positionAt(h.document.text.length);
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const lookup = vi.fn();
      h.commands.set("vscode.executeCompletionItemProvider", lookup);
      const invalidate = vi.fn(() => {
        if (change === "editor closes") h.api.window.activeTextEditor = undefined;
        else {
          // The selection can change before VS Code delivers its notification.
          const moved = h.document.positionAt(0);
          h.editor.selection = { active: moved, start: moved, end: moved };
        }
      });
      const status = {
        tooltip: "",
        dispose: vi.fn(),
        show() {
          if (status.tooltip === "Requesting suggestion") invalidate();
        },
      };
      vi.spyOn(h.api.window, "createStatusBarItem").mockReturnValue(
        status as unknown as VSCode.StatusBarItem,
      );
      const request = vi.fn<providerModule.ModelProvider["request"]>();
      vi.spyOn(providerModule, "createModelProvider").mockReturnValue({
        request,
        dispose: vi.fn(),
      });
      const events: SessionObservation[] = [];
      const session = createExtensionSession(h.api, h.context, {
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        expect(invalidate).toHaveBeenCalledOnce();
        expect(lookup).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(events).toContainEqual(
          expect.objectContaining({ stage: "validation", reason: "stale" }),
        );
      } finally {
        session.dispose();
      }
    },
  );

  it("waits for a foreground request before completing an anticipated blank line with shortlisting", async () => {
    const h = setup();
    h.settings.intelliSenseShortlist = true;
    const { source, acceptedEdit, reply, completedDocument } =
      shortlistFixture.anticipatedBlankLine;
    h.document.languageId = shortlistFixture.languageId;
    h.document.text = source;
    const cursor = h.document.positionAt(acceptedEdit.start);
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const lookup = vi.fn().mockResolvedValue({ items: [] });
    h.commands.set("vscode.executeCompletionItemProvider", lookup);
    Object.assign(h.document, {
      lineAt: (line: number) => ({ text: h.document.text.split("\n")[line] }),
      getWordRangeAtPosition: () => undefined,
    });
    const request = vi.fn<providerModule.ModelProvider["request"]>().mockResolvedValue({
      status: "completed",
      text: reply,
    });
    vi.spyOn(providerModule, "createModelProvider").mockReturnValue({ request, dispose: vi.fn() });
    let markAnticipated!: () => void;
    const anticipated = new Promise<void>((resolve) => {
      markAnticipated = resolve;
    });
    const create = anticipationModule.createAnticipationCoordinator;
    vi.spyOn(anticipationModule, "createAnticipationCoordinator").mockImplementation((host) => {
      const coordinator = create(host);
      return {
        ...coordinator,
        speculate: async () => {
          await coordinator.speculate();
          markAnticipated();
        },
      };
    });
    const session = createExtensionSession(h.api, h.context);
    try {
      expect(session.publish(session.snapshot()!, acceptedEdit)).toBe(true);
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      await bounded(anticipated);
      expect(lookup).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();

      const blank = { line: 1, character: 0 };
      h.editor.selection = { active: blank, start: blank, end: blank };
      await Promise.all(h.selection.fire({ textEditor: h.editor }));
      await session.trigger("manual");
      expect(lookup).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledOnce();
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      expect(h.document.text).toBe(completedDocument);
    } finally {
      session.dispose();
    }
  });

  it("accepts a validated FIM suggestion without a native provider query", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const position = h.document.positionAt(h.document.text.length);
    h.editor.selection = { active: position, start: position, end: position };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: "const value = 42",
                  },
                ],
              },
            ],
          }),
        ),
      ),
    );
    const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("automatic");
      await comparison.mock.results[0]!.value;
      expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
        "setContext",
        "openaiNextEdit.suggestionVisible",
        true,
      );
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("const value = 42");
    } finally {
      session.dispose();
      comparison.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("routes an accepted FIM insertion into a history driven Terra sequence", async () => {
    const h = setup();
    const prefix = "const value = ";
    h.document.text = prefix;
    const position = h.document.positionAt(prefix.length);
    h.editor.selection = { active: position, start: position, end: position };
    const envelope = (text: string) =>
      new Response(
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
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(envelope(`${prefix}42;`))
      .mockResolvedValueOnce(envelope(JSON.stringify({ edits: [] })));
    vi.stubGlobal("fetch", fetch);
    const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("automatic");
      await comparison.mock.results[0]!.value;
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      expect(h.document.text).toBe(`${prefix}42;`);

      const accepted = h.document.positionAt(h.document.text.length);
      h.editor.selection = { active: accepted, start: accepted, end: accepted };
      await session.trigger("automatic");

      expect(fetch).toHaveBeenCalledTimes(2);
      const first = JSON.parse(String(fetch.mock.calls[0][1].body));
      const second = JSON.parse(String(fetch.mock.calls[1][1].body));
      expect(first.model).toBe(providerModule.modelForRoute("continuation"));
      expect(second).toMatchObject({
        model: providerModule.modelForRoute("next-edit"),
        text: { format: { name: "next_edit_sequence" } },
      });
      const serializedInput = second.input[0].content
        .map((part: { text: string }) => part.text)
        .join("\n");
      expect(serializedInput).toContain('"kind":"assistant"');
      expect(serializedInput).toContain('"insertedText":"42;"');
    } finally {
      session.dispose();
      comparison.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps a completion available when syntax validation fails unexpectedly", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const position = h.document.positionAt(h.document.text.length);
    h.editor.selection = { active: position, start: position, end: position };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "const value = 42" }],
              },
            ],
          }),
        ),
      ),
    );
    const comparison = vi
      .spyOn(syntaxGate, "compareReplacementDiagnostics")
      .mockRejectedValue(new Error("parser unavailable"));
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      expect(comparison).toHaveBeenCalled();
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      expect(h.document.text).toBe("const value = 42");
    } finally {
      session.dispose();
      comparison.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("discards a completion when validation fails after cancellation", async () => {
    const f = delayedCompletionFixture();
    let reject!: (error: Error) => void;
    const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics").mockReturnValue(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    );
    try {
      const work = f.session.trigger("manual");
      await f.started;
      f.finish("42");
      await vi.waitFor(() => expect(comparison).toHaveBeenCalledOnce());
      f.session.dispose();
      reject(new Error("parser unavailable"));
      await work;
      expect(f.h.document.text).toBe("const value = ");
      expect(f.h.api.commands.executeCommand).not.toHaveBeenCalledWith(
        "editor.action.inlineSuggest.trigger",
      );
    } finally {
      f.session.dispose();
      comparison.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("does not accept while validation is pending, then accepts the validated suggestion", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const position = h.document.positionAt(h.document.text.length);
    h.editor.selection = { active: position, start: position, end: position };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: "const value = 42",
                  },
                ],
              },
            ],
          }),
        ),
      ),
    );
    let resolve!: (
      value: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
    ) => void;
    const comparison = new Promise<
      Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
    >((done) => {
      resolve = done;
    });
    const spy = vi.spyOn(syntaxGate, "compareReplacementDiagnostics").mockReturnValue(comparison);
    const session = createExtensionSession(h.api, h.context);
    try {
      const work = session.trigger("manual");
      await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce());
      const handoff = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      );
      expect(h.api.commands.executeCommand).not.toHaveBeenCalledWith(
        "setContext",
        "openaiNextEdit.suggestionVisible",
        true,
      );
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("const value = ");
      resolve({ status: "pass", introduced: [] });
      expect(await handoff).toEqual([]);
      await work;
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("const value = 42");
    } finally {
      session.dispose();
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("revalidates a FIM remainder against the document after matching typing", async () => {
    const h = setup();
    const prefix = "const x = ";
    const suffix = "; }";
    const typed = "foo({ a";
    h.document.text = prefix + suffix;
    const initial = h.document.positionAt(prefix.length);
    h.editor.selection = { active: initial, start: initial, end: initial };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: prefix + "foo({ a: 1 })" + suffix,
                  },
                ],
              },
            ],
          }),
        ),
      ),
    );
    const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("automatic");
      expect(
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          initial,
          {},
          { isCancellationRequested: false },
        ),
      ).toHaveLength(1);
      h.document.text = prefix + typed + suffix;
      h.document.version++;
      const moved = h.document.positionAt(prefix.length + typed.length);
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: prefix.length, rangeLength: 0, text: typed }],
      });
      h.selection.fire({ textEditor: h.editor });
      expect(comparison).toHaveBeenCalledTimes(2);
      expect((await comparison.mock.results[1]!.value).status).toBe("introduced");
      await Promise.resolve();
      expect(
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          moved,
          {},
          { isCancellationRequested: false },
        ),
      ).toEqual([]);
    } finally {
      session.dispose();
      comparison.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("preserves a pending validated remainder across a diagnostic change", async () => {
    const h = setup();
    const prefix = "const value = ";
    h.document.text = prefix;
    const initial = h.document.positionAt(prefix.length);
    h.editor.selection = { active: initial, start: initial, end: initial };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: prefix + "a+b;",
                  },
                ],
              },
            ],
          }),
        ),
      ),
    );
    const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
    let resolve!: (
      value: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
    ) => void;
    const pending = new Promise<
      Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
    >((done) => {
      resolve = done;
    });
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("automatic");
      comparison.mockReturnValueOnce(pending);
      h.document.text += "a";
      h.document.version++;
      const moved = h.document.positionAt(prefix.length + 1);
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: prefix.length, rangeLength: 0, text: "a" }],
      });
      h.selection.fire({ textEditor: h.editor });
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      resolve({ status: "pass", introduced: [] });
      const provide = () =>
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          moved,
          {},
          { isCancellationRequested: false },
        );
      await vi.waitFor(() => expect(provide()).toHaveLength(1));
      expect(provide()[0].insertText).toBe("+b;");
    } finally {
      session.dispose();
      comparison.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("permits a valid FIM retry after rejecting invalid syntax at the same cursor", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const position = h.document.positionAt(h.document.text.length);
    h.editor.selection = { active: position, start: position, end: position };
    const response = (text: string) =>
      new Response(
        JSON.stringify({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text,
                },
              ],
            },
          ],
        }),
      );
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response("const value = 42 + * 2"))
      .mockResolvedValueOnce(response("const value = 42"));
    vi.stubGlobal("fetch", fetch);
    const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      await comparison.mock.results[0]!.value;
      expect(h.api.commands.executeCommand).not.toHaveBeenCalledWith(
        "setContext",
        "openaiNextEdit.suggestionVisible",
        true,
      );
      await session.trigger("manual");
      expect(fetch).toHaveBeenCalledTimes(2);
      await comparison.mock.results[1]!.value;
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("const value = 42");
    } finally {
      session.dispose();
      comparison.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("handles a provider failure and permits a subsequent successful request", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const position = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: position, start: position, end: position };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("error", { status: 500 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "const value = 42" }],
              },
            ],
          }),
        ),
      );
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      expect(h.api.commands.executeCommand).not.toHaveBeenCalledWith(
        "editor.action.inlineSuggest.trigger",
      );
      await session.trigger("manual");
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
        "editor.action.inlineSuggest.trigger",
      );
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])(
    "handles directly reused model-generated missing import with stale=%s",
    async (stale) => {
      const h = setup();
      const anchor = "// dependencies";
      const callSite = "const value = formatLabel(label);";
      h.document.text = `${anchor}\n// middle\n${callSite}`;
      const initial = { line: 1, character: "// middle".length };
      const initialOffset = `${anchor}\n// middle`.length;
      const target = { line: 2, character: 0 };
      const origin = { line: 0, character: 0 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const added = 'import { formatLabel } from "./labels";\n';
      let releaseAction!: (value: unknown) => void;
      let actionStarted!: () => void;
      const nativeStarted = new Promise<void>((resolve) => {
        actionStarted = resolve;
      });
      let nativeActions: unknown;
      vi.mocked(h.api.commands.executeCommand).mockImplementation((command, ...args) => {
        if (command === "vscode.executeCodeActionProvider") {
          nativeActions = [
            {
              kind: { value: "source.addMissingImports.ts" },
              edit: {
                entries: () => [
                  [h.document.uri, [{ range: { start: origin, end: origin }, newText: added }]],
                ],
              },
            },
          ];
          if (stale) {
            actionStarted();
            return new Promise((resolve) => {
              releaseAction = resolve;
            });
          }
          return Promise.resolve(nativeActions);
        }
        return Promise.resolve(h.commands.get(command)?.(...args));
      });
      let started!: () => void;
      const providerStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          started();
          return Response.json({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({
                      edit: {
                        kind: "edit",
                        anchor,
                        occurrence: 0,
                        replacement: added + anchor,
                      },
                    }),
                  },
                ],
              },
            ],
          });
        }),
      );
      const events: SessionObservation[] = [];
      const session = createExtensionSession(h.api, h.context, {
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        expect(
          session.publish(session.snapshot()!, {
            start: initialOffset,
            end: initialOffset,
            text: "!",
          }),
        ).toBe(true);
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        await providerStarted;
        await new Promise<void>((resolve) => setImmediate(resolve));
        h.editor.selection = { active: target, start: target, end: target };
        const lookup = Promise.all(h.selection.fire({ textEditor: h.editor }));
        if (stale) {
          await nativeStarted;
          const moved = { line: 2, character: 1 };
          h.editor.selection = { active: moved, start: moved, end: moved };
          h.selection.fire({ textEditor: h.editor });
          releaseAction(nativeActions);
          await lookup;
          expect(h.commands.get("openaiNextEdit.navigateSuggestion")!()).toBe(false);
          expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
          expect(h.document.text).toBe(`${anchor}\n// middle!\n${callSite}`);
          return;
        }
        await lookup;
        expect(events).toContainEqual(
          expect.objectContaining({
            scopeKind: "automatic",
            stage: "anticipation",
            reason: "reused",
          }),
        );
        expect(h.commands.get("openaiNextEdit.navigateSuggestion")!()).toBe(true);
        expect(h.document.text).toBe(`${anchor}\n// middle!\n${callSite}`);
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        expect(h.document.text).toBe(`${added}${anchor}\n// middle!\n${callSite}`);
        expect(h.editor.selection.active).toEqual({ line: 3, character: 0 });
        expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
          "vscode.executeCodeActionProvider",
          h.document.uri,
          expect.objectContaining({ start: target, end: target }),
          "source.addMissingImports.ts",
          10,
        );
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it("rejects an invalid off-cursor speculative edit during selection handoff", async () => {
    const h = setup();
    h.settings.intelliSenseShortlist = false;
    h.document.text = "const x = 1;\nnext";
    const initial = { line: 0, character: 12 };
    h.editor.selection = { active: initial, start: initial, end: initial };
    let started!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        started();
        return Response.json({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify({
                    edit: {
                      anchor: "const x = 1;",
                      occurrence: 0,
                      replacement: "const x = 1 + * 2;",
                    },
                  }),
                },
              ],
            },
          ],
        });
      }),
    );
    const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
    vi.spyOn(HistoryTracker.prototype, "getRecords").mockReturnValue([]);
    const session = createExtensionSession(h.api, h.context);
    try {
      expect(session.publish(session.snapshot()!, { start: 12, end: 12, text: " " })).toBe(true);
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      await providerStarted;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const target = { line: 1, character: 0 };
      h.editor.selection = { active: target, start: target, end: target };
      await Promise.all(h.selection.fire({ textEditor: h.editor }));
      expect(comparison).toHaveBeenCalled();
      expect((await comparison.mock.results.at(-1)!.value).status).toBe("introduced");
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
      expect(h.document.text).toBe("const x = 1; \nnext");
    } finally {
      session.dispose();
      comparison.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("reuses a completed speculative edit when the cursor reaches its target", async () => {
    const h = setup();
    h.document.text = "a\nnext";
    const position = { line: 0, character: 1 };
    h.editor.selection = { active: position, start: position, end: position };
    let entered!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
      .mockImplementationOnce(async () => {
        entered();
        return { start: 3, end: 7, text: "later" };
      });
    let lookupStarted: number | undefined;
    let handedOff: number | undefined;
    let handoffRequestId: number | undefined;
    const observed: SessionObservation[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        observed.push(event);
        if (
          lookupStarted !== undefined &&
          handedOff === undefined &&
          event.scopeKind === "automatic" &&
          event.stage === "provider-handoff"
        ) {
          handedOff = monotonicPerformance.now();
          handoffRequestId = event.requestId;
        }
      },
    });
    try {
      await session.trigger("manual");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await started;
      await new Promise<void>((done) => setImmediate(done));
      const target = { line: 1, character: 0 };
      lookupStarted = monotonicPerformance.now();
      h.editor.selection = { active: target, start: target, end: target };
      await Promise.all(h.selection.fire({ textEditor: h.editor }));
      await session.trigger("automatic");
      expect(
        h.editProvider.provideInlineCompletionItems(
          h.document,
          target,
          {},
          { isCancellationRequested: false },
        ),
      ).toHaveLength(1);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a!\nlater");
      expect(request).toHaveBeenCalledTimes(2);
      const events = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      const accepted = events.filter((event: { stage: string }) => event.stage === "accepted");
      expect(accepted).toHaveLength(2);
      expect(events).toContainEqual(
        expect.objectContaining({ stage: "provider-handoff", requestId: accepted[1].requestId }),
      );
      expect(events.filter((event: { stage: string }) => event.stage === "request-start")).toEqual(
        [],
      );
      expect(handedOff).toBeDefined();
      const lookups = observed.filter(
        (event) =>
          event.scopeKind === "automatic" &&
          event.stage === "anticipation" &&
          (event.reason === "reused" || event.reason === "cache-miss"),
      );
      const hits = lookups.filter((event) => event.reason === "reused").length;
      const misses = lookups.filter((event) => event.reason === "cache-miss").length;
      expect(hits).toBeGreaterThan(0);
      expect(observed).toContainEqual(
        expect.objectContaining({
          scopeKind: "automatic",
          stage: "anticipation",
          reason: "reused",
          requestId: handoffRequestId,
        }),
      );
      const measuredRemainingWaitMs = handedOff! - lookupStarted;
      expect(Number.isFinite(measuredRemainingWaitMs)).toBe(true);
      expect(measuredRemainingWaitMs).toBeGreaterThanOrEqual(0);
      process.stdout.write(
        JSON.stringify({
          measurement: "completed-speculation-remaining-wait",
          sampleCount: 1,
          clock: "node:perf_hooks performance.now",
          boundary: "before target selection assignment to provider-handoff diagnostic callback",
          measuredRemainingWaitMs,
          automaticLookupCount: lookups.length,
          hits,
          misses,
          requestCount: request.mock.calls.length,
          acceptedCount: accepted.length,
          finalDocument: h.document.text,
        }) + "\n",
      );
    } finally {
      session.dispose();
    }
  });

  it("honors a delayed rejection when VS Code re-requests the same inline suggestion", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "next" }),
    });
    await session.trigger("manual");
    const provide = () =>
      h.inlineProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      );
    const [first] = provide();
    expect(provide()).toHaveLength(1);
    h.inlineProvider.handleEndOfLifetime(first, { kind: 1 });
    expect(provide()).toEqual([]);
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀bc");
    session.dispose();
  });

  it.each(["accept", "reject"] as const)(
    "parks an inline suggestion behind an incompatible widget and restores it to %s",
    async (outcome) => {
      const h = setup();
      const position = { line: 0, character: 3 };
      h.editor.selection = { active: position, start: position, end: position };
      const request = vi.fn(async () => ({ start: 3, end: 3, text: "next" }));
      const session = createExtensionSession(h.api, h.context, { request });
      await session.trigger("manual");
      const provide = () =>
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          position,
          {},
          { isCancellationRequested: false },
        );
      const [first] = provide();
      expect(first).toBeDefined();
      const provideConflict = () =>
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          position,
          { selectedCompletionInfo: { range: { start: position, end: position }, text: "other" } },
          { isCancellationRequested: false },
        );
      expect(provideConflict()).toEqual([]);
      expect(provideConflict()).toEqual([]);
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
      await h.commands.get(first.command.command)!(...first.command.arguments);
      expect(h.document.text).toBe("a😀bc");
      h.inlineProvider.handleEndOfLifetime(first, { kind: 1 });
      const [restored] = provide();
      expect(restored).toBeDefined();
      expect(request).toHaveBeenCalledTimes(1);
      if (outcome === "accept") {
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        expect(h.document.text).toBe("a😀nextbc");
      } else {
        h.inlineProvider.handleEndOfLifetime(restored, { kind: 1 });
        expect(provide()).toEqual([]);
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
        expect(h.document.text).toBe("a😀bc");
      }
      session.dispose();
    },
  );

  it("retains a navigated edit when the expected selection event arrives asynchronously", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 0, end: 1, text: "A" }),
    });
    await session.trigger("manual");
    expect(h.commands.get("openaiNextEdit.navigateSuggestion")!()).toBe(true);
    h.selection.fire({ textEditor: h.editor });
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("A😀bc");
    session.dispose();
  });

  it.each([
    ["\n", false, "match"],
    ["\r\n", false, "match"],
    ["\r\n", true, "match"],
    ["\n", false, "none"],
    ["\n", false, "mismatch"],
    ["\n", false, "otherUri"],
    ["\n", false, "disabled"],
    ["\n", false, "staleProvider"],
    ["\n", false, "timeout"],
  ])(
    "navigates a model-generated missing import with eol=%j stale=%s nativeMatch=%s",
    async (eol, stale, nativeMatch) => {
      const h = setup();
      const anchor = "// Dependencies";
      const callSite = 'const label = "🌱"; formatLabel(label);';
      const source = `${anchor}${eol}${eol}${callSite}`;
      const importLine = 'import { formatLabel } from "./labels";';
      const caret = { line: 2, character: callSite.indexOf("(label)") };
      const target = { line: 0, character: 0 };
      h.document.text = source;
      Object.assign(h.document, {
        eol: eol === "\r\n" ? h.api.EndOfLine.CRLF : h.api.EndOfLine.LF,
      });
      h.editor.selection = { active: caret, start: caret, end: caret };
      let releaseAction!: (value: unknown) => void;
      let actionRequested!: () => void;
      let pendingActions: unknown;
      const requested = new Promise<void>((resolve) => {
        actionRequested = resolve;
      });
      vi.mocked(h.api.commands.executeCommand).mockImplementation((command, ...args) => {
        if (command === "vscode.executeCodeActionProvider") {
          const actions =
            nativeMatch !== "none"
              ? [
                  {
                    kind: { value: "source.addMissingImports.ts" },
                    ...(nativeMatch === "disabled" ? { disabled: { reason: "disabled" } } : {}),
                    edit: {
                      entries: () => [
                        [
                          nativeMatch === "otherUri"
                            ? h.api.Uri.parse("file:///other.ts")
                            : h.document.uri,
                          [
                            {
                              range: { start: target, end: target },
                              newText:
                                nativeMatch === "mismatch"
                                  ? `import { other } from "./labels";${eol}`
                                  : `${importLine}${eol}`,
                            },
                          ],
                        ],
                      ],
                    },
                    command: { command: "native-import-command", title: "Add missing imports" },
                  },
                ]
              : [];
          if (nativeMatch === "staleProvider" || nativeMatch === "timeout") {
            pendingActions = actions;
            actionRequested();
            return new Promise((resolve) => {
              releaseAction = resolve;
            });
          }
          return Promise.resolve(actions);
        }
        return Promise.resolve(h.commands.get(command)?.(...args));
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({
                      edits: [
                        {
                          kind: "edit",
                          anchor,
                          occurrence: 0,
                          replacement: `${importLine}\n${anchor}`,
                        },
                      ],
                    }),
                  },
                ],
              },
            ],
          }),
        ),
      );
      const session = createExtensionSession(h.api, h.context);
      const accept = h.commands.get("openaiNextEdit.acceptSuggestion")!;
      try {
        if (nativeMatch === "timeout") vi.useFakeTimers();
        const request = h.commands.get("openaiNextEdit.requestSuggestion")!();
        if (nativeMatch === "staleProvider") {
          await requested;
          h.document.text = `// changed${eol}${source}`;
          h.document.version++;
          h.changes.fire({
            document: h.document,
            contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: `// changed${eol}` }],
          });
          await request;
          expect(await accept()).toBe(false);
          expect(h.document.text).toBe(`// changed${eol}${source}`);
          releaseAction(pendingActions);
          return;
        }
        if (nativeMatch === "timeout") {
          await requested;
          await vi.advanceTimersByTimeAsync(500);
        }
        await request;
        const [item] = h.editProvider.provideInlineCompletionItems(
          h.document,
          caret,
          {},
          {
            isCancellationRequested: false,
          },
        );
        expect(item).toMatchObject({
          insertText: `${importLine}${eol}${anchor}`,
          isInlineEdit: true,
        });
        expect(h.commands.get("openaiNextEdit.navigateSuggestion")!()).toBe(true);
        expect(h.editor.revealRange).toHaveBeenCalledWith(
          expect.objectContaining({ start: target, end: target }),
        );
        expect(h.editor.selection.active).toEqual(target);
        expect(h.document.text).toBe(source);

        if (stale) {
          const userEdit = `// Since changed${eol}`;
          h.document.text = userEdit + source;
          h.document.version++;
          h.changes.fire({
            document: h.document,
            contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: userEdit }],
          });
          expect(await accept()).toBe(false);
          expect(h.document.text).toBe(userEdit + source);
          expect(h.editor.selection.active).toEqual(target);
        } else {
          expect(await accept()).toBe(true);
          expect(await accept()).toBe(false);
          expect(h.document.text).toBe(`${importLine}${eol}${source}`);
          expect(h.editor.selection.active).toEqual(
            nativeMatch === "match"
              ? { ...caret, line: caret.line + 1 }
              : { line: 1, character: anchor.length },
          );
        }
        expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
          "vscode.executeCodeActionProvider",
          h.document.uri,
          expect.objectContaining({ start: caret, end: caret }),
          "source.addMissingImports.ts",
          10,
        );
        expect(h.api.commands.executeCommand).not.toHaveBeenCalledWith("native-import-command");
      } finally {
        session.dispose();
        if (nativeMatch === "timeout") vi.useRealTimers();
      }
    },
  );

  it("routes an automatic no-history missing import through a Luna cursor edit", async () => {
    const h = setup();
    const anchor = "// Dependencies";
    const callSite = 'const label = "🌱"; formatLabel(label);';
    const source = `${anchor}\n\n${callSite}`;
    const importLine = 'import { formatLabel } from "./labels";';
    h.document.text = source;
    const cursor = h.document.positionAt(source.indexOf("formatLabel"));
    const origin = { line: 0, character: 0 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    vi.mocked(h.api.commands.executeCommand).mockImplementation((command, ...args) => {
      if (command === "vscode.executeCodeActionProvider")
        return Promise.resolve([
          {
            kind: { value: "source.addMissingImports.ts" },
            edit: {
              entries: () => [
                [
                  h.document.uri,
                  [
                    {
                      range: { start: origin, end: origin },
                      newText: `${importLine}\n`,
                    },
                  ],
                ],
              ],
            },
          },
        ]);
      return Promise.resolve(h.commands.get(command)?.(...args));
    });
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  edit: {
                    anchor: source,
                    occurrence: 0,
                    replacement: `${importLine}\n${source}`,
                  },
                }),
              },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("automatic");
      await comparison.mock.results[0]!.value;
      const body = JSON.parse(String(fetch.mock.calls[0][1].body));
      expect(body.model).toBe(providerModule.modelForRoute("continuation"));
      const [item] = h.editProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      expect(item.insertText).toBe(`${importLine}\n`);
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      expect(h.document.text).toBe(`${importLine}\n${source}`);
      expect(h.editor.selection.active).toEqual({
        line: cursor.line + 1,
        character: cursor.character,
      });
    } finally {
      session.dispose();
      comparison.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("does not dispatch for a read-only filesystem and recovers when writable", async () => {
    const h = setup();
    h.filesystem.writable = false;
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    expect(session.snapshot()?.readOnly).toBe(true);
    await session.trigger("manual");
    expect(request).not.toHaveBeenCalled();
    h.filesystem.writable = true;
    await session.trigger("manual");
    expect(request).toHaveBeenCalledOnce();
    session.dispose();
  });

  it.each(["old", "new"] as const)(
    "retains the remaining inline suggestion when document event sees the %s caret",
    async (caretAtChange) => {
      const h = setup();
      const initial = { line: 0, character: 3 },
        moved = { line: 0, character: 4 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "next" });
      const session = createExtensionSession(h.api, h.context, { request });
      await session.trigger("manual");
      h.document.text = "a😀nbc";
      h.document.version++;
      if (caretAtChange === "new") h.editor.selection = { active: moved, start: moved, end: moved };
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "n" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        moved,
        {},
        { isCancellationRequested: false },
      );
      expect(items).toHaveLength(1);
      expect(items[0].insertText).toBe("ext");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a😀nextbc");
      const events = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      const accepted = events.find((event: { stage: string }) => event.stage === "accepted");
      expect(events).toContainEqual(
        expect.objectContaining({ stage: "provider-handoff", requestId: accepted.requestId }),
      );
      expect(events.filter((event: { stage: string }) => event.stage === "request-start")).toEqual(
        [],
      );
      expect(request).toHaveBeenCalledOnce();
      session.dispose();
    },
  );

  it("replaces prior activation registrations and safely deactivates repeatedly", () => {
    const h = setup();
    Object.assign(vscodeMock, h.api);
    const first = activate(h.context);
    const count = h.commands.size;
    const second = activate(h.context);
    expect(second).not.toBe(first);
    expect(h.commands.size).toBe(count);
    expect(h.changes.size).toBeGreaterThan(0);
    deactivate();
    deactivate();
    expect(h.commands.size).toBe(0);
    expect(h.changes.size).toBe(0);
  });

  it.each([
    ["historyRecords", 1],
    ["historyCharacters", 2],
  ] as const)(
    "bounds retained history by %s and resets on configuration change",
    async (setting, limit) => {
      const h = setup();
      h.settings[setting] = limit;
      const records = vi.spyOn(HistoryTracker.prototype, "getRecords");
      const session = createExtensionSession(h.api, h.context, { request: async () => undefined });
      try {
        h.document.text = "b😀bc";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
        });
        h.document.text = "c😀bc";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "c" }],
        });
        await session.trigger("manual");
        expect(records.mock.results.at(-1)?.value).toHaveLength(1);
        expect(records.mock.results.at(-1)?.value[0].changes[0]).toMatchObject({
          removedText: "b",
          insertedText: "c",
        });
        h.settings[setting] = 10;
        h.configuration.fire({ affectsConfiguration: () => true });
        await session.trigger("manual");
        expect(records.mock.results.at(-1)?.value).toEqual([]);
      } finally {
        session.dispose();
        records.mockRestore();
      }
    },
  );

  it("opens diagnostics and suppresses suggestions in its document", async () => {
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    await h.commands.get("openaiNextEdit.showDiagnostics")!();
    expect(h.api.workspace.openTextDocument).toHaveBeenCalledOnce();
    expect(h.api.window.showTextDocument).toHaveBeenCalledOnce();
    expect(typeof h.contentProvider.provideTextDocumentContent()).toBe("string");
    const diag = {
      ...h.document,
      uri: {
        scheme: "next-edit-diagnostics",
        toString: () => "next-edit-diagnostics:/suggestions.jsonl",
      },
    };
    h.api.window.activeTextEditor = { ...h.editor, document: diag } as unknown as VSCode.TextEditor;
    h.opened.fire(diag);
    h.changes.fire({ document: diag, contentChanges: [] });
    await session.trigger("manual");
    expect(request).not.toHaveBeenCalled();
    session.dispose();
  });

  it("limits automatic requests after a bulk change and recovers after the quiet period", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      const inserted = fixtureAscii(1001, "extension-bulk-change");
      h.document.text += inserted;
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 5, rangeLength: 0, text: inserted }],
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(request).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(700);
      await session.trigger("manual");
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("applies the exact edit advertised alongside a compatible completion widget item", async () => {
    const h = setup();
    h.document.text = "foo";
    const cursor = { line: 0, character: 3 },
      start = { line: 0, character: 0 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "bar" }),
    });
    await session.trigger("manual");
    const [item] = h.inlineProvider.provideInlineCompletionItems(
      h.document,
      cursor,
      { selectedCompletionInfo: { range: { start, end: cursor }, text: "foo" } },
      { isCancellationRequested: false },
    );
    expect(item.insertText).toBe("foobar");
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("foobar");
    session.dispose();
  });

  it.each([
    [1, "undo"],
    [2, "redo"],
  ] as const)("records editor change reason %s as %s", async (reason, origin) => {
    const h = setup();
    const record = vi.spyOn(HistoryTracker.prototype, "record");
    const session = createExtensionSession(h.api, h.context, { request: async () => undefined });
    h.document.text = "b😀bc";
    h.document.version++;
    h.changes.fire({
      document: h.document,
      reason,
      contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
    });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ origin }));
    session.dispose();
    record.mockRestore();
  });

  it("requests a suggestion through the registered command and accepts a public publication", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    await h.commands.get("openaiNextEdit.requestSuggestion")!();
    expect(request).toHaveBeenCalledOnce();
    expect(session.publish(session.snapshot()!, { start: 3, end: 3, text: "x" })).toBe(true);
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀xbc");
    session.dispose();
  });

  it.each([
    ["<|no_completion|>", 200, "no-edit"],
    ["<|no_completion|> extra", 200, "invalid-response"],
    ["unused", 401, "authentication-error"],
  ] as const)("reports completion outcome %s as %s", async (output, status, reason) => {
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: output }],
        },
      ],
    };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(expect.objectContaining({ stage: "validation", reason }));
      expect(h.api.commands.executeCommand).not.toHaveBeenCalledWith(
        "editor.action.inlineSuggest.trigger",
      );
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("writes API error details to Output without logging the response payload", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: "quota limit/unsafe", message: "private message" },
            private: "private payload",
          }),
          { status: 429, headers: { "x-request-id": "req/unsafe id" } },
        ),
      ),
    );
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const lines = h.appendOutputLine.mock.calls.map(([line]) => line);
      expect(lines).toContainEqual(expect.stringMatching(/\bhttpStatus=429\b/));
      const line = lines.find((value) => value.includes("httpStatus=429"))!;
      expect(line).toContain('errorCode="quota limit/unsafe"');
      expect(line).toContain('requestId="req/unsafe id"');
      expect(lines.join("\n")).not.toMatch(/private message|private payload/);
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['{"edits":[]}', 200, "no-edit"],
    ["unused", 500, "transport-error"],
  ] as const)("reports next-edit provider outcome %s", async (output, status, reason) => {
    const h = setup();
    h.document.text = "old value";
    h.editor.selection = {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 3 },
      active: { line: 0, character: 3 },
    };
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: output }],
            },
          ],
        }),
        { status },
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(expect.objectContaining({ stage: "validation", reason }));
      expect(h.editor.setDecorations).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each([{ kind: 2, userTypingDisagreed: true }, { kind: 1 }])(
    "clears an inline suggestion after native rejection %j",
    async (reason) => {
      const h = setup();
      const position = { line: 0, character: 3 };
      h.editor.selection = { active: position, start: position, end: position };
      const session = createExtensionSession(h.api, h.context, {
        request: async () => ({ start: 3, end: 3, text: "x" }),
      });
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      );
      h.inlineProvider.handleEndOfLifetime(item, reason);
      expect(
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          position,
          {},
          { isCancellationRequested: false },
        ),
      ).toEqual([]);
      session.dispose();
    },
  );

  it("invalidates a native acknowledgment without matching document evidence", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    await session.trigger("manual");
    const [item] = h.inlineProvider.provideInlineCompletionItems(
      h.document,
      position,
      {},
      { isCancellationRequested: false },
    );
    h.commands.get(item.command.command)!(...item.command.arguments);
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀bc");
    session.dispose();
  });

  it.each([
    [429, { error: {} }, "rate-limit"],
    [200, { status: "incomplete", output: [] }, "invalid-response"],
    [
      200,
      {
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "refusal", refusal: "no" }],
          },
        ],
      },
      "refusal",
    ],
    [200, { status: "completed", output: null }, "invalid-response"],
  ])("reports provider response %s in diagnostics", async (status, body, reason) => {
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status })),
    );
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(expect.objectContaining({ stage: "validation", reason }));
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("reports provider timeout without presenting a suggestion", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.settings.requestTimeoutMs = 10;
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})));
    const session = createExtensionSession(h.api, h.context);
    try {
      const work = session.trigger("manual");
      await vi.advanceTimersByTimeAsync(10);
      await work;
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({ stage: "validation", reason: "timeout" }),
      );
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("handles invalid next-edit output without presenting it", async () => {
    const h = setup();
    h.document.text = "old value";
    h.editor.selection = {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 3 },
      active: { line: 0, character: 3 },
    };
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "not json" }],
        },
      ],
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({ stage: "validation", reason: "invalid-response" }),
      );
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("excludes a file when its real path cannot be resolved", async () => {
    const h = setup();
    h.document.uri.fsPath = `${process.cwd()}/missing-file`;
    const request = vi.fn();
    const session = createExtensionSession(h.api, h.context, { request });
    expect(session.snapshot()?.excluded).toBe(true);
    await session.trigger("manual");
    expect(request).not.toHaveBeenCalled();
    session.dispose();
  });

  it("does not re-trigger on context exit by default", async () => {
    vi.useFakeTimers();
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "x" });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      const next = { line: 0, character: 4 };
      h.editor.selection = { active: next, start: next, end: next };
      h.selection.fire({ textEditor: h.editor });
      await vi.advanceTimersByTimeAsync(2000);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("does not treat an unsuccessful editor edit as acceptance", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    h.editor.edit = async () => false;
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    await session.trigger("manual");
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀bc");
    session.dispose();
  });

  it("opens a newly observed text document for subsequent history tracking", async () => {
    const h = setup();
    const record = vi.spyOn(HistoryTracker.prototype, "record");
    const session = createExtensionSession(h.api, h.context, { request: async () => undefined });
    h.opened.fire(h.document);
    h.document.text = "b😀bc";
    h.document.version++;
    h.changes.fire({
      document: h.document,
      contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
    });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ afterText: "b😀bc" }));
    session.dispose();
    record.mockRestore();
  });

  it("records cancellation when the editor changes during an actual provider request", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    let entered!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => {
        entered();
        return new Promise(() => {});
      }),
    );
    const session = createExtensionSession(h.api, h.context);
    try {
      const work = session.trigger("manual");
      await started;
      h.selection.fire({ textEditor: h.editor });
      await work;
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({ stage: "validation", reason: "cancelled" }),
      );
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("reports a no-op next edit as suppressed", async () => {
    const h = setup();
    h.document.text = "old value";
    h.editor.selection = {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 3 },
      active: { line: 0, character: 3 },
    };
    const output = JSON.stringify({
      edits: [
        {
          kind: "edit",
          anchor: "old",
          occurrence: 0,
          replacement: "old",
        },
      ],
    });
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: output }],
        },
      ],
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({ stage: "validation", reason: "suppressed" }),
      );
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("applies a newly lowered history budget before the configuration notification arrives", async () => {
    const h = setup();
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: '{"edits":[]}' }],
        },
      ],
    };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      await session.trigger("manual");
      expect(String(fetch.mock.calls[0][1].body)).toContain("removedText");
      h.settings.historyCharacters = 1;
      await session.trigger("manual");
      expect(String(fetch.mock.calls[1][1].body)).not.toContain("removedText");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("publishes a queued future edit only after the predicted first edit is accepted", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    await session.trigger("manual");
    const future = {
      ...session.snapshot()!,
      version: 2,
      text: "a😀xbc",
      cursor: 4,
      selection: { start: 4, end: 4 },
    };
    expect(session.enqueue(future, { start: 4, end: 4, text: "y" })).toBe(true);
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀xbc");
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀xybc");
    const events = h.contentProvider
      .provideTextDocumentContent()
      .split("\n")
      .map((line: string) => JSON.parse(line));
    const accepted = events.filter((event: { stage: string }) => event.stage === "accepted");
    expect(accepted).toHaveLength(2);
    expect(events).toContainEqual(
      expect.objectContaining({ stage: "provider-handoff", requestId: accepted[1].requestId }),
    );
    expect(events.filter((event: { stage: string }) => event.stage === "request-start")).toEqual(
      [],
    );
    session.dispose();
  });

  it("clears a queued future edit when the current suggestion is invalidated", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    await session.trigger("manual");
    const future = {
      ...session.snapshot()!,
      version: 2,
      text: "a😀xbc",
      cursor: 4,
      selection: { start: 4, end: 4 },
    };
    expect(session.enqueue(future, { start: 4, end: 4, text: "y" })).toBe(true);
    h.selection.fire({ textEditor: h.editor });
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀bc");
    session.dispose();
  });

  it.each(["cancelled", "busy"] as const)(
    "reports a controlled %s provider outcome",
    async (providerStatus) => {
      const h = setup();
      h.document.text = "const value = ";
      const cursor = { line: 0, character: h.document.text.length };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const method = vi
        .spyOn(completion, "requestCompletionResult")
        .mockResolvedValue({ status: "provider_failure", providerStatus });
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger("manual");
        const entries = h.contentProvider
          .provideTextDocumentContent()
          .split("\n")
          .map((line: string) => JSON.parse(line));
        expect(entries).toContainEqual(
          expect.objectContaining({
            stage: "validation",
            reason: providerStatus === "cancelled" ? "cancelled" : "transport-error",
          }),
        );
      } finally {
        session.dispose();
        method.mockRestore();
      }
    },
  );

  it("reports an independently cancelled next-edit provider without logging failure", async () => {
    const h = setup();
    const method = vi
      .spyOn(edits, "generateNextEdits")
      .mockResolvedValue({ status: "provider_failure", providerStatus: "cancelled" });
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({ stage: "validation", reason: "cancelled" }),
      );
    } finally {
      session.dispose();
      method.mockRestore();
    }
  });

  it("ignores an invalid saved history URI and still serves the active request", async () => {
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    h.document.text = "b😀bc";
    h.document.version++;
    h.changes.fire({
      document: h.document,
      contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
    });
    const getRecords = HistoryTracker.prototype.getRecords;
    const history = vi.spyOn(HistoryTracker.prototype, "getRecords").mockImplementation(function (
      this: HistoryTracker,
    ) {
      return getRecords.call(this).map((record) => ({ ...record, fileId: "invalid-history-uri" }));
    });
    const original = h.api.Uri.parse;
    h.api.Uri.parse = ((value: string) => {
      if (value === "invalid-history-uri") throw new Error("invalid URI");
      return original(value);
    }) as typeof h.api.Uri.parse;
    try {
      await session.trigger("manual");
      expect(request).toHaveBeenCalledOnce();
    } finally {
      h.api.Uri.parse = original;
      history.mockRestore();
      session.dispose();
    }
  });

  it("drops history when the configured record limit is zero", async () => {
    const h = setup();
    h.settings.historyRecords = 0;
    const records = vi.spyOn(HistoryTracker.prototype, "getRecords");
    const session = createExtensionSession(h.api, h.context, { request: async () => undefined });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      await session.trigger("manual");
      expect(records.mock.results.at(-1)?.value).toEqual([]);
    } finally {
      session.dispose();
      records.mockRestore();
    }
  });

  it.each([-1, 1.5, "invalid", 1001])(
    "uses the default history limit for invalid setting %s",
    async (value) => {
      const h = setup();
      h.settings.historyRecords = value;
      const records = vi.spyOn(HistoryTracker.prototype, "getRecords");
      const session = createExtensionSession(h.api, h.context, { request: async () => undefined });
      try {
        h.document.text = "b😀bc";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
        });
        await session.trigger("manual");
        expect(records.mock.results.at(-1)?.value).toHaveLength(1);
      } finally {
        session.dispose();
        records.mockRestore();
      }
    },
  );

  it("does not request with no workspace folder and ignores startup diagnostic documents", async () => {
    const h = setup();
    h.api.workspace.workspaceFolders = undefined;
    const diagnostic = {
      ...h.document,
      uri: {
        scheme: "next-edit-diagnostics",
        toString: () => "next-edit-diagnostics:/suggestions.jsonl",
      },
    };
    (h.api.workspace.textDocuments as unknown as object[]).push(diagnostic);
    const request = vi.fn();
    const session = createExtensionSession(h.api, h.context, { request });
    expect(session.snapshot()?.excluded).toBe(true);
    await session.trigger("manual");
    expect(request).not.toHaveBeenCalled();
    h.configuration.fire({ affectsConfiguration: () => true });
    session.dispose();
  });

  it("does not let a stale inline lifecycle callback dismiss a replacement", async () => {
    const h = setup();
    const position = { line: 0, character: 3 };
    h.editor.selection = { active: position, start: position, end: position };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    await session.trigger("manual");
    const provide = () =>
      h.inlineProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      );
    const [old] = provide();
    h.commands.get("openaiNextEdit.dismissSuggestion")!();
    expect(session.publish(session.snapshot()!, { start: 3, end: 3, text: "new" })).toBe(true);
    h.inlineProvider.handleEndOfLifetime(old, { kind: 1 });
    expect(provide()[0].insertText).toBe("new");
    session.dispose();
  });

  it("records a rejected controlled request as cancelled when invalidated", async () => {
    const h = setup();
    let reject!: (reason: Error) => void;
    let entered!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const session = createExtensionSession(h.api, h.context, {
      request: async () => {
        entered();
        return new Promise((_resolve, fail) => {
          reject = fail;
        });
      },
    });
    const work = session.trigger("manual");
    await started;
    h.selection.fire({ textEditor: h.editor });
    reject(new Error("cancelled"));
    await work;
    const entries = h.contentProvider
      .provideTextDocumentContent()
      .split("\n")
      .map((line: string) => JSON.parse(line));
    expect(entries).toContainEqual(
      expect.objectContaining({ stage: "validation", reason: "cancelled" }),
    );
    session.dispose();
  });

  it("cancels a pending automatic request if settings disable it before the debounce fires", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      h.settings.enabled = false;
      await vi.advanceTimersByTimeAsync(300);
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("invalidates a partially typed suggestion if the resulting caret does not match", async () => {
    const h = setup();
    const initial = { line: 0, character: 3 };
    h.editor.selection = { active: initial, start: initial, end: initial };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "next" }),
    });
    await session.trigger("manual");
    h.document.text = "a😀nbc";
    h.document.version++;
    h.changes.fire({
      document: h.document,
      contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "n" }],
    });
    const elsewhere = { line: 0, character: 0 };
    h.editor.selection = { active: elsewhere, start: elsewhere, end: elsewhere };
    h.selection.fire({ textEditor: h.editor });
    expect(
      h.inlineProvider.provideInlineCompletionItems(
        h.document,
        elsewhere,
        {},
        { isCancellationRequested: false },
      ),
    ).toEqual([]);
    session.dispose();
  });

  it.each(["historyRecords", "historyCharacters", "unrelated"])(
    "handles relevant configuration notification for %s",
    async (changed) => {
      const h = setup();
      const records = vi.spyOn(HistoryTracker.prototype, "open");
      const session = createExtensionSession(h.api, h.context, { request: async () => undefined });
      records.mockClear();
      if (changed !== "unrelated") h.settings[changed] = 1;
      const notification = {
        affectsConfiguration: (name: string) =>
          name === "openaiNextEdit" || name === `openaiNextEdit.${changed}`,
      };
      h.configuration.fire(notification);
      expect(records).toHaveBeenCalledTimes(changed === "unrelated" ? 0 : 1);
      records.mockClear();
      h.configuration.fire(notification);
      expect(records).not.toHaveBeenCalled();
      session.dispose();
      records.mockRestore();
    },
  );

  it("initializes when credentials invalidate synchronously during registration", async () => {
    const h = setup();
    const original = credentialModule.createVSCodeCredentialProvider;
    const credentials = vi
      .spyOn(credentialModule, "createVSCodeCredentialProvider")
      .mockImplementation((host, environment, invalidate) => {
        invalidate();
        return original(host, environment, invalidate);
      });
    const request = vi.fn().mockResolvedValue(undefined);
    try {
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        await session.trigger("manual");
        expect(request).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
      }
    } finally {
      credentials.mockRestore();
    }
  });

  it("fails closed when exclusions become invalid before the configuration event", () => {
    const h = setup();
    const session = createExtensionSession(h.api, h.context);
    h.settings.exclusions = "invalid";
    expect(session.snapshot()?.excluded).toBe(true);
    session.dispose();
  });

  it("cancels a credential change before transport without sending a request", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const oldKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const original = completion.requestCompletionResult;
    let capturedSignal: AbortSignal | undefined;
    let eventFired = false;
    const method = vi
      .spyOn(completion, "requestCompletionResult")
      .mockImplementation((context, provider, signal) => {
        capturedSignal = signal;
        h.settings.apiKey = "";
        h.configuration.fire({
          affectsConfiguration: (name: string) =>
            name === "openaiNextEdit" || name === "openaiNextEdit.apiKey",
        });
        eventFired = true;
        return original(context, provider, signal);
      });
    const events: SessionObservation[] = [];
    const session = createExtensionSession(h.api, h.context, {
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      expect(eventFired).toBe(true);
      expect(capturedSignal?.aborted).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
      expect(events).toContainEqual(expect.objectContaining({ stage: "invalidation" }));
      expect(events.some((event) => event.stage === "provider-handoff")).toBe(false);
    } finally {
      session.dispose();
      method.mockRestore();
      vi.unstubAllGlobals();
      if (oldKey !== undefined) process.env.OPENAI_API_KEY = oldKey;
    }
  });

  it("reports a controlled suppressed completion without claiming cancellation", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const method = vi
      .spyOn(completion, "requestCompletionResult")
      .mockResolvedValue({ status: "suppressed" });
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({ stage: "validation", reason: "suppressed" }),
      );
    } finally {
      session.dispose();
      method.mockRestore();
    }
  });

  it("suppresses an automatic result that would rewrite the just accepted edit", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 3, end: 3, text: "x" })
      .mockResolvedValueOnce({ start: 3, end: 4, text: "y" });
    const session = createExtensionSession(h.api, h.context, { request });
    await session.trigger("manual");
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    await session.trigger("automatic");
    const entries = h.contentProvider
      .provideTextDocumentContent()
      .split("\n")
      .map((line: string) => JSON.parse(line));
    expect(entries).toContainEqual(
      expect.objectContaining({ stage: "validation", reason: "suppressed" }),
    );
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀xbc");
    session.dispose();
  });

  it.each([false, true])(
    "uses the default timeout for zero timeout setting (configuration refresh: %s)",
    async (refresh) => {
      vi.useFakeTimers();
      const h = setup();
      h.settings.requestTimeoutMs = 0;
      h.document.text = "const value = ";
      const cursor = { line: 0, character: h.document.text.length };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})));
      const session = createExtensionSession(h.api, h.context);
      try {
        if (refresh) h.configuration.fire({ affectsConfiguration: () => true });
        let finished = false;
        const work = session.trigger("manual").then(() => {
          finished = true;
        });
        await vi.advanceTimersByTimeAsync(29999);
        expect(finished).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await work;
        expect(finished).toBe(true);
        const entries = h.contentProvider
          .provideTextDocumentContent()
          .split("\n")
          .map((line: string) => JSON.parse(line));
        expect(entries).toContainEqual(
          expect.objectContaining({ stage: "validation", reason: "timeout" }),
        );
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it("does not send speculation if its context is no longer available", async () => {
    const h = setup();
    h.document.text = "a\nnext";
    const position = { line: 0, character: 1 };
    h.editor.selection = { active: position, start: position, end: position };
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 1, end: 1, text: "!" }),
    });
    await session.trigger("manual");
    const collect = vi.spyOn(contextModule, "collectContext").mockResolvedValue(undefined);
    try {
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await new Promise<void>((done) => setImmediate(done));
      expect(collect).toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      collect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("refuses to apply if the document changes at the mutation boundary", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    await session.trigger("manual");
    let version = 1,
      armed = false;
    Object.defineProperty(h.document, "version", {
      configurable: true,
      get() {
        const value = version;
        if (armed) {
          armed = false;
          version++;
        }
        return value;
      },
    });
    vi.mocked(h.api.commands.executeCommand).mockImplementation((command, ...args) => {
      if (command === "setContext" && args[1] === false) armed = true;
      return Promise.resolve(undefined);
    });
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀bc");
    expect(version).toBe(2);
    session.dispose();
  });

  it("does not expose an inline item when there is no active editor", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    await session.trigger("manual");
    h.api.window.activeTextEditor = undefined;
    expect(
      h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      ),
    ).toEqual([]);
    session.dispose();
  });

  it("preserves acceptance when the editor emits a synchronous selection event during apply", async () => {
    const h = setup();
    h.editorEvents.selectionDuringEdit = true;
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    await session.trigger("manual");
    await h.commands.get("openaiNextEdit.acceptSuggestion")!();
    expect(h.document.text).toBe("a😀xbc");
    expect(h.document.version).toBe(2);
    session.dispose();
  });

  it("does not navigate a preview if the active editor disappears during validation", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 0, end: 1, text: "A" }),
    });
    await session.trigger("manual");
    const getText = h.document.getText.bind(h.document);
    h.document.getText = () => {
      const text = getText();
      h.api.window.activeTextEditor = undefined;
      return text;
    };
    expect(h.commands.get("openaiNextEdit.navigateSuggestion")!()).toBe(false);
    expect(h.document.text).toBe("a😀bc");
    session.dispose();
  });

  it("does not dispatch if the workspace closes as context collection begins", async () => {
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const original = contextModule.collectContext;
    const collect = vi.spyOn(contextModule, "collectContext").mockImplementation((...args) => {
      h.api.workspace.workspaceFolders = undefined;
      return original(...args);
    });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      collect.mockRestore();
    }
  });

  it("does not resolve a preview editor after the active editor closes", async () => {
    const h = setup();
    const original = previewModule.createVSCodeEditPreview;
    let options!: Parameters<typeof original>[0];
    const create = vi
      .spyOn(previewModule, "createVSCodeEditPreview")
      .mockImplementation((value) => {
        options = value;
        return original(value);
      });
    const session = createExtensionSession(h.api, h.context);
    try {
      const snapshot = session.snapshot()!;
      expect(options.editorForSnapshot(snapshot)).toBe(h.editor);
      h.api.window.activeTextEditor = undefined;
      expect(options.editorForSnapshot(snapshot)).toBeUndefined();
    } finally {
      session.dispose();
      create.mockRestore();
    }
  });

  it("does not send a transport request when credentials vanish after eligibility", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    let available = true;
    const credential = vi
      .spyOn(credentialModule, "createVSCodeCredentialProvider")
      .mockReturnValue({
        acquire: () =>
          available
            ? { apiKey: "test-key", revision: "test" as credentialModule.CredentialRevision }
            : undefined,
        getStatus: () => ({ state: available ? "ready" : "failed", message: "" }),
        reportAuthenticationFailure: vi.fn(),
        onDidChange: () => ({ dispose() {} }),
        dispose() {},
      });
    const original = completion.requestCompletionResult;
    const complete = vi
      .spyOn(completion, "requestCompletionResult")
      .mockImplementation((...args) => {
        available = false;
        return original(...args);
      });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      expect(fetch).not.toHaveBeenCalled();
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({ stage: "validation", reason: "authentication-error" }),
      );
    } finally {
      session.dispose();
      credential.mockRestore();
      complete.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each(["old", "new"] as const)(
    "does not request again when typing fully consumes the suggestion with the %s caret during the document event",
    async (caretAtChange) => {
      vi.useFakeTimers();
      const h = setup();
      const initial = { line: 0, character: 3 },
        moved = { line: 0, character: 7 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "next" });
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        await session.trigger("manual");
        h.document.text = "a😀nextbc";
        h.document.version++;
        if (caretAtChange === "new")
          h.editor.selection = { active: moved, start: moved, end: moved };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "next" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        await vi.advanceTimersByTimeAsync(1000);
        expect(request).toHaveBeenCalledOnce();
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            moved,
            {},
            { isCancellationRequested: false },
          ),
        ).toEqual([]);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("a😀nextbc");
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("cancels the pending typing debounce when the suggestion is dismissed", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      h.commands.get("openaiNextEdit.dismissSuggestion")!();
      await vi.advanceTimersByTimeAsync(300);
      expect(request).not.toHaveBeenCalled();
      h.document.text = "c😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "c" }],
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    [1, "undo"],
    [2, "redo"],
  ] as const)("does not reuse a suggestion after %s change", async (reason, _name) => {
    const h = setup();
    const initial = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: initial, start: initial, end: initial };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "next" }),
    });
    await session.trigger("manual");
    h.document.text = "a😀nbc";
    h.document.version++;
    h.editor.selection = { active: moved, start: moved, end: moved };
    h.changes.fire({
      document: h.document,
      reason,
      contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "n" }],
    });
    h.selection.fire({ textEditor: h.editor });
    expect(
      h.inlineProvider.provideInlineCompletionItems(
        h.document,
        moved,
        {},
        { isCancellationRequested: false },
      ),
    ).toEqual([]);
    session.dispose();
  });

  it.each(["related document", "history"] as const)(
    "does not reuse speculation after a change to %s",
    async (change) => {
      const h = setup();
      h.document.text = "a\nnext";
      const related = {
        uri: {
          scheme: "file",
          fsPath: `${process.cwd()}/src/history/index.ts`,
          toString: () => pathToFileURL(`${process.cwd()}/src/history/index.ts`).toString(),
        },
        languageId: "typescript",
        text: "related",
        positionAt(offset: number) {
          return { line: 0, character: Math.min(offset, this.text.length) };
        },
        getText() {
          return this.text;
        },
      };
      (h.api.workspace.textDocuments as unknown as object[]).push(related);
      const cursor = { line: 0, character: 1 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      let speculativeStarted!: () => void;
      const started = new Promise<void>((done) => {
        speculativeStarted = done;
      });
      const request = vi
        .fn()
        .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
        .mockImplementationOnce(async () => {
          speculativeStarted();
          return { start: 3, end: 7, text: "later" };
        })
        .mockResolvedValue(undefined);
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        await started;
        await new Promise<void>((done) => setImmediate(done));
        if (change === "related document") related.text = "changed";
        else {
          related.text = "changed";
          h.changes.fire({
            document: related,
            contentChanges: [{ rangeOffset: 0, rangeLength: 7, text: "changed" }],
          });
          related.text = "related";
          h.changes.fire({
            document: related,
            contentChanges: [{ rangeOffset: 0, rangeLength: 7, text: "related" }],
          });
        }
        const target = { line: 1, character: 0 };
        h.editor.selection = { active: target, start: target, end: target };
        h.selection.fire({ textEditor: h.editor });
        await session.trigger("automatic");
        expect(request).toHaveBeenCalledTimes(3);
        expect(request.mock.calls[2][0]).toMatchObject({ cursor: 3, text: "a!\nnext" });
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("a!\nnext");
      } finally {
        session.dispose();
      }
    },
  );

  it("does not count an injected request as a network dispatch", async () => {
    const h = setup();
    const session = createExtensionSession(h.api, h.context, { request: async () => undefined });
    await session.trigger("manual");
    const entries = h.contentProvider
      .provideTextDocumentContent()
      .split("\n")
      .map((line: string) => JSON.parse(line));
    expect(
      entries
        .filter((entry: { stage: string }) => entry.stage === "request-start")
        .every((entry: { requestCount?: number }) => !entry.requestCount),
    ).toBe(true);
    session.dispose();
  });

  it("records provider dispatch, usage and acceptance in diagnostics and Output", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "const value = 42",
            },
          ],
        },
      ],
      usage: {
        input_tokens: 12,
        output_tokens: 2,
        total_tokens: 14,
        input_tokens_details: { cached_tokens: 4 },
      },
    };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      expect(h.appendOutputLine).toHaveBeenNthCalledWith(1, "Extension active.");
      await session.trigger("manual");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries.filter((entry: { stage: string }) => entry.stage === "request-start")).toEqual(
        [expect.objectContaining({ requestCount: 1 })],
      );
      expect(entries).toContainEqual(
        expect.objectContaining({
          stage: "response-usable",
          inputTokens: 12,
          outputTokens: 2,
          cachedInputTokens: 4,
        }),
      );
      expect(entries).toContainEqual(expect.objectContaining({ stage: "accepted" }));
      const outputLines = h.appendOutputLine.mock.calls.map(([line]) => line);
      expect(outputLines).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^request=\d+ stage=routing route=continuation elapsedMs=\d+$/),
          expect.stringMatching(/^request=\d+ stage=request-start elapsedMs=\d+ requestCount=1$/),
          expect.stringMatching(
            /^request=\d+ stage=response-usable elapsedMs=\d+ inputTokens=12 outputTokens=2 cachedInputTokens=4$/,
          ),
          expect.stringMatching(/^request=\d+ stage=accepted\b/),
        ]),
      );
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("treats fully typed advertised text as user input when no native acknowledgment arrives", async () => {
    vi.useFakeTimers();
    const h = setup();
    const initial = { line: 0, character: 3 },
      moved = { line: 0, character: 7 };
    h.editor.selection = { active: initial, start: initial, end: initial };
    const record = vi.spyOn(HistoryTracker.prototype, "record");
    const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "next" });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      expect(
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          initial,
          {},
          { isCancellationRequested: false },
        ),
      ).toHaveLength(1);
      h.document.text = "a😀nextbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "next" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      const unrelated = { line: 0, character: 0 };
      h.editor.selection = { active: unrelated, start: unrelated, end: unrelated };
      h.selection.fire({ textEditor: h.editor });
      await vi.advanceTimersByTimeAsync(1000);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ origin: undefined }));
      expect(request).toHaveBeenCalledOnce();
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a😀nextbc");
    } finally {
      session.dispose();
      record.mockRestore();
      vi.useRealTimers();
    }
  });

  it("uses FIM for a blank predicted line and reuses only the matching foreground request", async () => {
    const h = setup();
    h.settings.intelliSenseShortlist = false;
    h.document.text = "a\n  ";
    const cursor = { line: 0, character: 1 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const envelope = (text: string) =>
      new Response(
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
    let started!: () => void;
    const speculative = new Promise<void>((done) => {
      started = done;
    });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        envelope(
          JSON.stringify({
            edits: [{ kind: "edit", anchor: "a", occurrence: 0, replacement: "a!" }],
          }),
        ),
      )
      .mockImplementationOnce(async () => {
        started();
        return envelope("a!\nvalue  ");
      });
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await speculative;
      await new Promise<void>((done) => setImmediate(done));
      expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toMatchObject({
        model: providerModule.modelForRoute("next-edit"),
        service_tier: "fast",
      });
      const speculativeBody = JSON.parse(String(fetch.mock.calls[1][1].body));
      expect(speculativeBody).toMatchObject({
        model: providerModule.modelForRoute("continuation"),
        service_tier: "fast",
      });
      expect(speculativeBody.text).not.toHaveProperty("format");
      const input = JSON.parse(speculativeBody.input);
      expect(input).toMatchObject({ prefix: "", before: "a!\n", after: "  ", suffix: "" });
      const target = { line: 1, character: 0 };
      h.editor.selection = { active: target, start: target, end: target };
      h.selection.fire({ textEditor: h.editor });
      await session.trigger("automatic");
      expect(fetch).toHaveBeenCalledTimes(2);
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        target,
        {},
        { isCancellationRequested: false },
      );
      expect(items[0].insertText).toBe("value");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("does not reschedule a dismissed document change when its selection event arrives late", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      h.commands.get("openaiNextEdit.dismissSuggestion")!();
      h.selection.fire({ textEditor: h.editor });
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("records unacknowledged typing before a manual request and ignores a late acknowledgment after another edit", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 },
      moved = { line: 0, character: 7 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const record = vi.spyOn(HistoryTracker.prototype, "record");
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 3, end: 3, text: "next" })
      .mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a😀nextbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "next" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      await session.trigger("manual");
      expect(record.mock.calls[0][0]).toMatchObject({ origin: undefined, afterText: "a😀nextbc" });
      h.document.text = "a😀nextbc!";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 9, rangeLength: 0, text: "!" }],
      });
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(record).toHaveBeenCalledTimes(2);
      expect(record.mock.calls.map(([event]) => event.afterText)).toEqual([
        "a😀nextbc",
        "a😀nextbc!",
      ]);
    } finally {
      session.dispose();
      record.mockRestore();
    }
  });

  it("invalidates work but does not schedule active-editor inference for a background document change", async () => {
    vi.useFakeTimers();
    const h = setup();
    let started!: (signal: AbortSignal) => void;
    let finish!: (edit: undefined) => void;
    const entered = new Promise<AbortSignal>((done) => {
      started = done;
    });
    const request = vi.fn((_snapshot, signal: AbortSignal) => {
      started(signal);
      return new Promise<undefined>((done) => {
        finish = done;
      });
    });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      const work = session.trigger("manual");
      const signal = await entered;
      const related = {
        uri: {
          scheme: "file",
          toString: () => pathToFileURL(`${process.cwd()}/src/history/index.ts`).toString(),
        },
        text: "changed",
        getText() {
          return this.text;
        },
      };
      h.changes.fire({
        document: related,
        contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: "changed" }],
      });
      expect(signal.aborted).toBe(true);
      finish(undefined);
      await work;
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["before", "after"] as const)(
    "ignores a stale native acknowledgment %s the newer mutation",
    async (timing) => {
      const h = setup();
      const position = { line: 0, character: 3 },
        after = { line: 0, character: 4 };
      h.editor.selection = { active: position, start: position, end: position };
      const request = vi
        .fn()
        .mockResolvedValueOnce({ start: 3, end: 3, text: "x" })
        .mockResolvedValueOnce({ start: 3, end: 3, text: "y" });
      const record = vi.spyOn(HistoryTracker.prototype, "record");
      const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        await session.trigger("manual");
        const provide = () =>
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            position,
            {},
            { isCancellationRequested: false },
          );
        const [old] = provide();
        h.commands.get("openaiNextEdit.dismissSuggestion")!();
        await session.trigger("manual");
        const [current] = provide();
        const mutate = () => {
          h.document.text = "a😀ybc";
          h.document.version++;
          h.changes.fire({
            document: h.document,
            contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "y" }],
          });
          h.editor.selection = { active: after, start: after, end: after };
          h.selection.fire({ textEditor: h.editor });
        };
        if (timing === "after") mutate();
        h.commands.get(old.command.command)!(...old.command.arguments);
        if (timing === "before") mutate();
        h.commands.get(current.command.command)!(...current.command.arguments);
        expect(record).toHaveBeenCalledTimes(1);
        expect(record.mock.calls[0][0]).toMatchObject({ provisional: true, afterText: "a😀ybc" });
        expect(classify.mock.results[0].value).toBe(true);
        expect((classify.mock.contexts[0] as HistoryTracker).getRecords()[0].kind).toBe(
          "assistant",
        );
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("a😀ybc");
      } finally {
        session.dispose();
        record.mockRestore();
        classify.mockRestore();
      }
    },
  );

  it.each(["open document", "workspace folders"] as const)(
    "invalidates pending inference when %s changes",
    async (change) => {
      const h = setup();
      let entered!: (signal: AbortSignal) => void;
      let finish!: (value: undefined) => void;
      const started = new Promise<AbortSignal>((done) => {
        entered = done;
      });
      const request = vi.fn((_snapshot, signal: AbortSignal) => {
        entered(signal);
        return new Promise<undefined>((done) => {
          finish = done;
        });
      });
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        const work = session.trigger("manual");
        const signal = await started;
        if (change === "open document") {
          const related = {
            ...h.document,
            uri: {
              scheme: "file",
              fsPath: `${process.cwd()}/src/history/index.ts`,
              toString: () => pathToFileURL(`${process.cwd()}/src/history/index.ts`).toString(),
            },
          };
          h.opened.fire(related);
        } else h.folders.fire({ added: [], removed: [] });
        expect(signal.aborted).toBe(true);
        finish(undefined);
        await work;
        expect(request).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
      }
    },
  );

  it("sends bounded active-file diagnostic ranges and controlled descriptions without raw messages", async () => {
    const h = setup();
    h.document.text = "😀old value";
    h.editor.selection = {
      start: { line: 0, character: 2 },
      end: { line: 0, character: 5 },
      active: { line: 0, character: 5 },
    };
    vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
      {
        range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } },
        severity: 1,
        message: "private diagnostic message",
      },
    ] as unknown as readonly VSCode.Diagnostic[]);
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: '{"edits":[]}' }],
        },
      ],
    };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      expect(h.api.languages.getDiagnostics).toHaveBeenCalledWith(h.document.uri);
      const payload = String(fetch.mock.calls[0][1].body);
      const parts = JSON.parse(payload).input[0].content.map((part: { text: string }) =>
        JSON.parse(part.text),
      );
      const live = parts.find((part: { diagnostics?: unknown }) => part.diagnostics);
      expect(live.diagnostics).toEqual([{ message: "Warning", start: 2, end: 5, severity: 1 }]);
      expect(payload).not.toContain("private diagnostic message");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("never reads diagnostics for an excluded active file", async () => {
    const h = setup();
    h.settings.exclusions = ["**"];
    const request = vi.fn();
    const session = createExtensionSession(h.api, h.context, { request });
    await session.trigger("manual");
    expect(h.api.languages.getDiagnostics).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    session.dispose();
  });

  it("invalidates a presented inline item on a queued selection event", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const events: SessionObservation[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "next" }),
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      expect(
        h.inlineProvider.provideInlineCompletionItems(h.document, cursor, {}, {}),
      ).toHaveLength(1);
      h.selection.fire({ textEditor: h.editor });
      expect(events.some((event) => event.stage === "invalidation")).toBe(true);
      expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
        "editor.action.inlineSuggest.hide",
      );
      expect(h.inlineProvider.provideInlineCompletionItems(h.document, cursor, {}, {})).toEqual([]);
    } finally {
      session.dispose();
    }
  });

  it.each(["document-change", "selection-change", "window-focus-change"] as const)(
    "reports %s when an offered replacement preview is invalidated",
    async (cause) => {
      const h = setup();
      h.document.text = "write";
      const cursor = { line: 0, character: 5 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const events: SessionObservation[] = [];
      const session = createExtensionSession(h.api, h.context, {
        request: async () => ({ start: 0, end: 5, text: "print" }),
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        expect(
          h.editProvider.provideInlineCompletionItems(h.document, cursor, {}, {}),
        ).toHaveLength(1);
        if (cause === "document-change") {
          h.document.text = "write(";
          h.document.version++;
          h.changes.fire({
            document: h.document,
            contentChanges: [{ rangeOffset: 5, rangeLength: 0, text: "(" }],
          });
        } else if (cause === "selection-change") {
          const moved = { line: 0, character: 4 };
          h.editor.selection = { active: moved, start: moved, end: moved };
          h.selection.fire({ textEditor: h.editor, kind: 1 });
        } else {
          h.api.window.state = { focused: false, active: false };
          h.windowState.fire(h.api.window.state);
        }
        expect(events).toContainEqual(
          expect.objectContaining({ stage: "invalidation", reason: "stale", cause }),
        );
        expect(h.appendOutputLine.mock.calls.map(([line]) => line)).toContainEqual(
          expect.stringMatching(new RegExp(`stage=invalidation\\b.*\\bcause=${cause}\\b`)),
        );
      } finally {
        session.dispose();
      }
    },
  );

  it("cancels a recreated session's request on focus loss and recovers on a new command", async () => {
    const h = setup();
    const oldRequest = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockResolvedValue(undefined);
    const first = createExtensionSession(h.api, h.context, { request: oldRequest });
    await first.trigger("manual");
    expect(oldRequest).toHaveBeenCalledOnce();
    first.dispose();
    first.dispose();

    const session = createExtensionSession(h.api, h.context, { request });
    const original = contextModule.collectContext;
    const collect = vi.spyOn(contextModule, "collectContext");
    try {
      await h.api.commands.executeCommand("openaiNextEdit.requestSuggestion");
      expect(request).toHaveBeenCalledOnce();
      collect.mockImplementation((...args) => {
        h.api.window.state = { ...h.api.window.state, focused: false };
        h.windowState.fire(h.api.window.state);
        h.api.window.state = { ...h.api.window.state, focused: true };
        return original(...args);
      });
      await h.api.commands.executeCommand("openaiNextEdit.requestSuggestion");
      expect(request).toHaveBeenCalledOnce();
      collect.mockRestore();
      h.api.window.state = { ...h.api.window.state, focused: true };
      h.windowState.fire(h.api.window.state);
      await h.api.commands.executeCommand("openaiNextEdit.requestSuggestion");
      expect(request).toHaveBeenCalledTimes(2);
      expect(oldRequest).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      collect.mockRestore();
    }
  });

  it("invalidates an in-flight request when active-file diagnostics change", async () => {
    const h = setup();
    let entered!: (signal: AbortSignal) => void;
    let finish!: (value: undefined) => void;
    const started = new Promise<AbortSignal>((done) => {
      entered = done;
    });
    const session = createExtensionSession(h.api, h.context, {
      request: (_snapshot, signal) => {
        entered(signal);
        return new Promise((done) => {
          finish = done;
        });
      },
    });
    try {
      const work = session.trigger("manual");
      const signal = await started;
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: 0,
        },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      expect(signal.aborted).toBe(true);
      finish(undefined);
      await work;
    } finally {
      session.dispose();
    }
  });

  it("caps active diagnostics and excludes those outside the collected context", async () => {
    const h = setup();
    h.document.text = "abcdefghij";
    h.settings.contextBefore = 1;
    h.settings.contextAfter = 1;
    h.editor.selection = {
      start: { line: 0, character: 4 },
      end: { line: 0, character: 5 },
      active: { line: 0, character: 5 },
    };
    const inside = {
      range: { start: { line: 0, character: 4 }, end: { line: 0, character: 5 } },
      severity: 0,
      message: "private",
    };
    const outside = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      severity: 1,
      message: "outside",
    };
    vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
      outside,
      ...Array.from({ length: 55 }, () => inside),
    ] as unknown as readonly VSCode.Diagnostic[]);
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: '{"edits":[]}' }],
        },
      ],
    };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const payload = String(fetch.mock.calls[0][1].body);
      const parts = JSON.parse(payload).input[0].content.map((part: { text: string }) =>
        JSON.parse(part.text),
      );
      const live = parts.find((part: { diagnostics?: unknown }) => part.diagnostics);
      expect(live.diagnostics).toHaveLength(50);
      expect(
        live.diagnostics.every(
          (d: { start: number; end: number; message: string }) =>
            d.start === 4 && d.end === 5 && d.message === "Error",
        ),
      ).toBe(true);
      expect(payload).not.toContain("private");
      expect(payload).not.toContain("outside");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("reclassifies only an exact late native acceptance without disturbing newer history or preview", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    try {
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      h.document.text = "a😀xbc!";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 6, rangeLength: 0, text: "!" }],
      });
      expect(session.publish(session.snapshot()!, { start: 4, end: 4, text: "y" })).toBe(true);
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(classify).toHaveBeenCalledOnce();
      expect(classify.mock.results[0].value).toBe(true);
      const tracker = classify.mock.contexts[0] as HistoryTracker;
      expect(tracker.getRecords().map((record) => record.kind)).toEqual(["assistant", "insertion"]);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a😀xybc!");
    } finally {
      session.dispose();
      classify.mockRestore();
    }
  });

  it("does not report acceptance for a dismissed suggestion or expose document text in diagnostics", async () => {
    const h = setup();
    h.document.text = "private-source = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async (snapshot) => ({
        start: snapshot.cursor,
        end: snapshot.cursor,
        text: "private-suggestion",
      }),
    });
    try {
      await session.trigger("manual");
      h.commands.get("openaiNextEdit.dismissSuggestion")!();
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      const rendered = h.contentProvider.provideTextDocumentContent();
      const entries = rendered.split("\n").map((line: string) => JSON.parse(line));
      expect(entries.some((entry: { stage: string }) => entry.stage === "accepted")).toBe(false);
      expect(rendered).not.toContain("private-source");
      expect(rendered).not.toContain("private-suggestion");
      expect(rendered).not.toContain("test-key");
    } finally {
      session.dispose();
    }
  });

  it("timestamps request dispatch before a delayed usable response", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    let entered!: () => void, resolve!: (response: Response) => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        entered();
        return new Promise<Response>((done) => {
          resolve = done;
        });
      }),
    );
    const session = createExtensionSession(h.api, h.context);
    try {
      const work = session.trigger("manual");
      await started;
      await vi.advanceTimersByTimeAsync(125);
      resolve(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: "const value = 42",
                  },
                ],
              },
            ],
          }),
        ),
      );
      await work;
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      const dispatch = entries.find((entry: { stage: string }) => entry.stage === "request-start");
      const response = entries.find(
        (entry: { stage: string }) => entry.stage === "response-usable",
      );
      expect(response.elapsedMs - dispatch.elapsedMs).toBeGreaterThanOrEqual(125);
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("accepts an earlier identical advertised item and publishes its queued successor", async () => {
    const h = setup();
    const initial = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: initial, start: initial, end: initial };
    const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "x" });
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      const provide = () =>
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          initial,
          {},
          { isCancellationRequested: false },
        );
      const [first] = provide();
      const [second] = provide();
      expect(first.insertText).toBe("x");
      expect(second.insertText).toBe("x");
      const future = {
        ...session.snapshot()!,
        version: 2,
        text: "a😀xbc",
        cursor: 4,
        selection: { start: 4, end: 4 },
      };
      expect(session.enqueue(future, { start: 4, end: 4, text: "y" })).toBe(true);
      h.document.text = "a😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      h.commands.get(first.command.command)!(...first.command.arguments);
      expect(classify).toHaveBeenCalledOnce();
      expect(classify.mock.results[0].value).toBe(true);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a😀xybc");
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      classify.mockRestore();
    }
  });

  it.each(["refusal", "incomplete"] as const)(
    "reports usage for a dispatched %s without declaring a usable response",
    async (outcome) => {
      const h = setup();
      h.document.text = "const value = ";
      const cursor = { line: 0, character: h.document.text.length };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const usage = {
        input_tokens: 12,
        output_tokens: 2,
        total_tokens: 14,
        input_tokens_details: { cached_tokens: 4 },
      };
      const body =
        outcome === "refusal"
          ? {
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "refusal", refusal: "no" }],
                },
              ],
              usage,
            }
          : { status: "incomplete", output: [], usage };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger("manual");
        const entries = h.contentProvider
          .provideTextDocumentContent()
          .split("\n")
          .map((line: string) => JSON.parse(line));
        expect(entries).toContainEqual(
          expect.objectContaining({ stage: "request-start", requestCount: 1 }),
        );
        expect(entries).toContainEqual(
          expect.objectContaining({
            stage: "validation",
            reason: outcome === "refusal" ? "refusal" : "invalid-response",
            inputTokens: 12,
            outputTokens: 2,
            cachedInputTokens: 4,
          }),
        );
        expect(entries.some((entry: { stage: string }) => entry.stage === "response-usable")).toBe(
          false,
        );
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(["request", "publication"] as const)(
    "correlates acceptance after navigation from a %s without inventing a network dispatch",
    async (source) => {
      const h = setup();
      const cursor = { line: 0, character: 3 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const request = vi.fn().mockResolvedValue({ start: 0, end: 1, text: "A" });
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        if (source === "request") await session.trigger("manual");
        else
          expect(session.publish(session.snapshot()!, { start: 0, end: 1, text: "A" })).toBe(true);
        expect(h.commands.get("openaiNextEdit.navigateSuggestion")!()).toBe(true);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("A😀bc");
        const entries = h.contentProvider
          .provideTextDocumentContent()
          .split("\n")
          .map((line: string) => JSON.parse(line));
        const handoff = entries.find(
          (entry: { stage: string }) => entry.stage === "provider-handoff",
        );
        const accepted = entries.find((entry: { stage: string }) => entry.stage === "accepted");
        expect(accepted).toMatchObject({ requestId: handoff.requestId });
        expect(
          entries.filter((entry: { stage: string }) => entry.stage === "request-start"),
        ).toEqual([]);
        expect(request).toHaveBeenCalledTimes(source === "request" ? 1 : 0);
      } finally {
        session.dispose();
      }
    },
  );

  it("ignores a late native acknowledgement when history retention is disabled", async () => {
    const h = setup();
    h.settings.historyRecords = 0;
    const cursor = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    try {
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      h.commands.get("openaiNextEdit.dismissSuggestion")!();
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(h.document.text).toBe("a😀xbc");
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries.some((entry: { stage: string }) => entry.stage === "accepted")).toBe(false);
    } finally {
      session.dispose();
    }
  });

  it("leaves active work running when diagnostics change for a different file", async () => {
    const h = setup();
    let entered!: (signal: AbortSignal) => void;
    let finish!: (value: undefined) => void;
    const started = new Promise<AbortSignal>((done) => {
      entered = done;
    });
    const session = createExtensionSession(h.api, h.context, {
      request: (_snapshot, signal) => {
        entered(signal);
        return new Promise((done) => {
          finish = done;
        });
      },
    });
    try {
      const work = session.trigger("manual");
      const signal = await started;
      h.diagnosticsChanged.fire({ uris: [{ toString: () => "file:///another.ts" }] });
      expect(signal.aborted).toBe(false);
      finish(undefined);
      await work;
    } finally {
      session.dispose();
    }
  });

  it("does not retain a diagnostic description outside the known severity values", async () => {
    const h = setup();
    h.document.text = "old value";
    h.editor.selection = {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 3 },
      active: { line: 0, character: 3 },
    };
    vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        severity: 99,
        message: "sensitive",
      },
    ] as unknown as readonly VSCode.Diagnostic[]);
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: '{"edits":[]}' }],
        },
      ],
    };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const payload = String(fetch.mock.calls[0][1].body);
      expect(payload).toContain("Diagnostic");
      expect(payload).not.toContain("sensitive");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["manual", false],
    ["automatic", false],
    ["automatic", true],
  ] as const)(
    "looks up speculation at foreground request for %s (overlap: %s)",
    async (kind, overlap) => {
      const h = setup();
      h.document.text = "a\nnext";
      const initial = { line: 0, character: 1 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      let entered!: () => void;
      const started = new Promise<void>((done) => {
        entered = done;
      });
      const request = vi
        .fn()
        .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
        .mockImplementationOnce(async () => {
          entered();
          return overlap ? { start: 1, end: 2, text: "?" } : { start: 3, end: 7, text: "later" };
        })
        .mockResolvedValue(undefined);
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        await started;
        await new Promise<void>((done) => setImmediate(done));
        const target = { line: 1, character: 0 };
        h.editor.selection = { active: target, start: target, end: target };
        await session.trigger(kind);
        expect(request).toHaveBeenCalledTimes(2);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe(overlap ? "a!\nnext" : "a!\nlater");
      } finally {
        session.dispose();
      }
    },
  );

  it.each([true, false])(
    "runs next-edit speculation through the real provider (edit: %s)",
    async (hasEdit) => {
      const h = setup();
      h.document.text = "a\nnext";
      const initial = { line: 0, character: 1 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const envelope = (value: object) =>
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: JSON.stringify(value) }],
              },
            ],
          }),
        );
      let entered!: () => void;
      const started = new Promise<void>((done) => {
        entered = done;
      });
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          envelope({ edits: [{ kind: "edit", anchor: "a", occurrence: 0, replacement: "a!" }] }),
        )
        .mockImplementationOnce(async () => {
          entered();
          return envelope(
            hasEdit
              ? { edit: { kind: "edit", anchor: "next", occurrence: 0, replacement: "later" } }
              : { edit: null },
          );
        })
        .mockResolvedValue(envelope({ edits: [] }));
      vi.stubGlobal("fetch", fetch);
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        await started;
        await new Promise<void>((done) => setImmediate(done));
        const target = { line: 1, character: 0 };
        h.editor.selection = { active: target, start: target, end: target };
        await session.trigger("automatic");
        expect(fetch).toHaveBeenCalledTimes(hasEdit ? 2 : 3);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe(hasEdit ? "a!\nlater" : "a!\nnext");
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it("evicts an old native receipt when its configured history bound is exceeded", async () => {
    const h = setup();
    h.settings.historyRecords = 1;
    const firstCursor = { line: 0, character: 3 },
      secondCursor = { line: 0, character: 4 },
      end = { line: 0, character: 5 };
    h.editor.selection = { active: firstCursor, start: firstCursor, end: firstCursor };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 3, end: 3, text: "x" })
      .mockResolvedValueOnce({ start: 4, end: 4, text: "y" });
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      const [first] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        firstCursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.editor.selection = { active: secondCursor, start: secondCursor, end: secondCursor };
      h.selection.fire({ textEditor: h.editor });
      await session.trigger("manual");
      const [second] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        secondCursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a😀xybc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 4, rangeLength: 0, text: "y" }],
      });
      h.editor.selection = { active: end, start: end, end };
      h.selection.fire({ textEditor: h.editor });
      h.commands.get(first.command.command)!(...first.command.arguments);
      expect(classify).not.toHaveBeenCalled();
      h.commands.get(second.command.command)!(...second.command.arguments);
      expect(classify).toHaveBeenCalledOnce();
      expect(classify.mock.results[0].value).toBe(true);
      expect(h.document.text).toBe("a😀xybc");
    } finally {
      session.dispose();
      classify.mockRestore();
    }
  });

  it("rejects native acknowledgment after the active editor closes", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    try {
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.api.window.activeTextEditor = undefined;
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(classify).not.toHaveBeenCalled();
      expect(h.document.text).toBe("a😀xbc");
    } finally {
      session.dispose();
      classify.mockRestore();
    }
  });

  it("does not record a network dispatch for a pre-cancelled provider request", async () => {
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const method = vi
      .spyOn(completion, "requestCompletionResult")
      .mockImplementation(async (_context, provider) => {
        const cancelled = new AbortController();
        cancelled.abort();
        const outcome = await provider.request({ input: "test" }, cancelled.signal);
        return {
          status: "provider_failure",
          providerStatus: outcome.status === "cancelled" ? "cancelled" : "transport_error",
        };
      });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      const events = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(events.filter((event: { stage: string }) => event.stage === "request-start")).toEqual(
        [],
      );
      expect(events).toContainEqual(
        expect.objectContaining({ stage: "validation", reason: "cancelled" }),
      );
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      method.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each(["completed", "refused"] as const)(
    "preserves dispatch count without inventing a timestamp for %s",
    async (status) => {
      const h = setup();
      h.document.text = "const value = ";
      const cursor = { line: 0, character: h.document.text.length };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const create = vi.spyOn(providerModule, "createModelProvider").mockImplementation(() => ({
        dispose: vi.fn(),
        request: async (_input, _signal, observer) => {
          observer?.({ status, dispatchAttempts: 1 });
          return status === "completed" ? { status, text: "42" } : { status };
        },
      }));
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger("manual");
        const events = h.contentProvider
          .provideTextDocumentContent()
          .split("\n")
          .map((line: string) => JSON.parse(line));
        expect(
          events.filter((event: { stage: string }) => event.stage === "request-start"),
        ).toEqual([]);
        expect(events.filter((event: { requestCount?: number }) => event.requestCount)).toEqual([
          expect.objectContaining({ stage: "validation", requestCount: 1 }),
        ]);
        expect(events.some((event: { stage: string }) => event.stage === "response-usable")).toBe(
          status === "completed",
        );
      } finally {
        session.dispose();
        create.mockRestore();
      }
    },
  );

  it("requests at the final caret after a rename burst reports intermediate insertion-start selections", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.document.text = "class Buffer { #limit; use() { return this.#limit; } }";
    const start = h.document.text.indexOf("#limit");
    const initial = h.document.positionAt(start);
    h.editor.selection = { active: initial, start: initial, end: initial };
    const request = vi.fn().mockResolvedValue(undefined);
    const getRecords = vi.spyOn(HistoryTracker.prototype, "getRecords");
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = h.document.text.slice(0, start) + "#" + h.document.text.slice(start + 6);
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: start, rangeLength: 6, text: "#" }],
      });
      let offset = start + 1;
      for (const character of "capacity") {
        h.document.text =
          h.document.text.slice(0, offset) + character + h.document.text.slice(offset);
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: character }],
        });
        const interim = h.document.positionAt(offset);
        h.editor.selection = { active: interim, start: interim, end: interim };
        h.selection.fire({ textEditor: h.editor });
        offset++;
      }
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        {
          range: { start: { line: 0, character: start }, end: { line: 0, character: offset } },
          severity: 0,
        },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      const final = h.document.positionAt(offset);
      h.editor.selection = { active: final, start: final, end: final };
      h.selection.fire({ textEditor: h.editor });
      await vi.advanceTimersByTimeAsync(300);
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0][0]).toMatchObject({
        cursor: offset,
        text: h.document.text,
        version: h.document.version,
      });
      expect(h.document.text).toContain("#capacity");
      expect(
        getRecords.mock.results.some(({ value }) =>
          value?.some((record: { afterText: string }) => record.afterText === h.document.text),
        ),
      ).toBe(true);
    } finally {
      session.dispose();
      getRecords.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["stay", "navigate"] as const)(
    "does not request when the interim caret %s",
    async (action) => {
      vi.useFakeTimers();
      const h = setup();
      h.document.text = "const value = proces;";
      const offset = h.document.text.indexOf("proces") + "proces".length;
      const initial = h.document.positionAt(offset);
      h.editor.selection = { active: initial, start: initial, end: initial };
      const request = vi.fn().mockResolvedValue(undefined);
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        h.document.text = "const value = process;";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "s" }],
        });
        h.selection.fire({ textEditor: h.editor });
        if (action === "navigate") {
          const moved = h.document.positionAt(0);
          h.editor.selection = { active: moved, start: moved, end: moved };
          h.selection.fire({ textEditor: h.editor });
        }
        await vi.advanceTimersByTimeAsync(300);
        const final = h.document.positionAt(offset + 1);
        h.editor.selection = { active: final, start: final, end: final };
        h.selection.fire({ textEditor: h.editor });
        await vi.advanceTimersByTimeAsync(300);
        expect(request).not.toHaveBeenCalled();
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("rejects a final caret arriving after the interim deadline even before its timer runs", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.document.text = "const value = proces;";
    const offset = h.document.text.indexOf("proces") + "proces".length;
    const initial = h.document.positionAt(offset);
    h.editor.selection = { active: initial, start: initial, end: initial };
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "const value = process;";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "s" }],
      });
      h.selection.fire({ textEditor: h.editor });
      vi.setSystemTime(Date.now() + 300);
      const final = h.document.positionAt(offset + 1);
      h.editor.selection = { active: final, start: final, end: final };
      h.selection.fire({ textEditor: h.editor });
      await vi.advanceTimersByTimeAsync(300);
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("cancels an earlier typing debounce when a native suggestion is inserted", async () => {
    vi.useFakeTimers();
    const h = setup();
    const cursor = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "x" });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "b😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      h.commands.get(item.command.command)!(...item.command.arguments);
      await vi.advanceTimersByTimeAsync(300);
      expect(request).toHaveBeenCalledOnce();
      expect(h.document.text).toBe("b😀xbc");
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("omits diagnostics if the active document is removed from the workspace during context collection", async () => {
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const original = contextModule.collectContext;
    const collect = vi.spyOn(contextModule, "collectContext").mockImplementation((...args) => {
      (h.api.workspace.textDocuments as unknown as object[]).splice(0);
      return original(...args);
    });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      vi.mocked(h.api.languages.getDiagnostics).mockClear();
      await session.trigger("manual");
      expect(h.api.languages.getDiagnostics).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      collect.mockRestore();
    }
  });

  it.each(["no edit", "failure"] as const)(
    "does not repeat a fast manual request after a pending typing event returns %s",
    async (outcome) => {
      vi.useFakeTimers();
      const h = setup();
      const initial = { line: 0, character: 3 },
        moved = { line: 0, character: 4 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const request =
        outcome === "failure"
          ? vi.fn().mockRejectedValue(new Error("failed"))
          : vi.fn().mockResolvedValue(undefined);
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        h.document.text = "a😀nbc";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "n" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        await session.trigger("manual");
        h.selection.fire({ textEditor: h.editor });
        await vi.advanceTimersByTimeAsync(300);
        expect(request).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("clears a pending typing timer when a directly published native edit is inserted", async () => {
    vi.useFakeTimers();
    const h = setup();
    const cursor = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      expect(session.publish(session.snapshot()!, { start: 3, end: 3, text: "x" })).toBe(true);
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "b😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      h.commands.get(item.command.command)!(...item.command.arguments);
      await vi.advanceTimersByTimeAsync(300);
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("does not acknowledge a native insertion before its cursor reaches the resulting position", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    try {
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(classify).not.toHaveBeenCalled();
      const events = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(events.some((event: { stage: string }) => event.stage === "accepted")).toBe(false);
    } finally {
      session.dispose();
      classify.mockRestore();
    }
  });

  it("does not attribute an evicted history record to a late native acknowledgment", async () => {
    const h = setup();
    h.settings.historyRecords = 1;
    const cursor = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    try {
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      h.document.text = "a😀xbc!";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 6, rangeLength: 0, text: "!" }],
      });
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(classify).toHaveBeenCalledOnce();
      expect(classify.mock.results[0].value).toBe(false);
      const events = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(events.some((event: { stage: string }) => event.stage === "accepted")).toBe(false);
    } finally {
      session.dispose();
      classify.mockRestore();
    }
  });

  it.each(["start", "end"] as const)(
    "does not mark native insertion selected if selection %s differs from cursor",
    async (different) => {
      const h = setup();
      const cursor = { line: 0, character: 3 },
        moved = { line: 0, character: 4 },
        other = { line: 0, character: 5 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
      const session = createExtensionSession(h.api, h.context, {
        request: async () => ({ start: 3, end: 3, text: "x" }),
      });
      try {
        await session.trigger("manual");
        const [item] = h.inlineProvider.provideInlineCompletionItems(
          h.document,
          cursor,
          {},
          { isCancellationRequested: false },
        );
        h.document.text = "a😀xbc";
        h.document.version++;
        h.editor.selection = {
          active: moved,
          start: different === "start" ? cursor : moved,
          end: different === "end" ? other : moved,
        };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
        });
        h.commands.get("openaiNextEdit.dismissSuggestion")!();
        h.commands.get(item.command.command)!(...item.command.arguments);
        expect(classify).not.toHaveBeenCalled();
        expect(h.document.text).toBe("a😀xbc");
      } finally {
        session.dispose();
        classify.mockRestore();
      }
    },
  );

  it("does not infer a single cursor movement from a multi-change event", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bd";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [
          { rangeOffset: 0, rangeLength: 1, text: "b" },
          { rangeOffset: 4, rangeLength: 1, text: "d" },
        ],
      });
      h.selection.fire({ textEditor: h.editor });
      await vi.advanceTimersByTimeAsync(300);
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("falls back to a foreground request when continuation speculation returns no edit", async () => {
    const h = setup();
    h.settings.intelliSenseShortlist = false;
    h.document.text = "a\n  ";
    const cursor = { line: 0, character: 1 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const envelope = (text: string) =>
      new Response(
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
    let entered!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        envelope(
          JSON.stringify({
            edits: [{ kind: "edit", anchor: "a", occurrence: 0, replacement: "a!" }],
          }),
        ),
      )
      .mockImplementationOnce(async () => {
        entered();
        return envelope("<|no_completion|>");
      })
      .mockResolvedValue(envelope("<|no_completion|>"));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      await session.trigger("manual");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await started;
      await new Promise<void>((done) => setImmediate(done));
      const target = { line: 1, character: 0 };
      h.editor.selection = { active: target, start: target, end: target };
      await session.trigger("automatic");
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(h.document.text).toBe("a!\n  ");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("does not navigate or claim acceptance when there is no current suggestion", () => {
    const h = setup();
    const session = createExtensionSession(h.api, h.context);
    expect(h.commands.get("openaiNextEdit.navigateSuggestion")!()).toBe(false);
    expect(h.contentProvider.provideTextDocumentContent()).toBe("");
    session.dispose();
  });

  it("does not advertise a native item when an acceptance token cannot be issued", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const original = acceptanceModule.createAcceptanceController;
    const create = vi
      .spyOn(acceptanceModule, "createAcceptanceController")
      .mockImplementation((host) => {
        const controller = original(host);
        const observe = controller.observePreview;
        let calls = 0;
        return {
          ...controller,
          observePreview: (...args) => (++calls === 1 ? observe(...args) : undefined),
        };
      });
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    try {
      await session.trigger("manual");
      expect(
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          cursor,
          {},
          { isCancellationRequested: false },
        ),
      ).toEqual([]);
    } finally {
      session.dispose();
      create.mockRestore();
    }
  });

  it("preserves pending typing work when active diagnostics change and uses the latest diagnostics", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.document.text = "old value";
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };
    vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
      { range, severity: 0, message: "old private message" },
    ] as unknown as readonly VSCode.Diagnostic[]);
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: '{"edits":[]}' }],
        },
      ],
    };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      h.document.text = "new value";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 3, text: "new" }],
      });
      await vi.advanceTimersByTimeAsync(150);
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        { range, severity: 1, message: "new private message" },
      ] as unknown as readonly VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(300);
      expect(fetch).toHaveBeenCalledOnce();
      const payload = String(fetch.mock.calls[0][1].body);
      const parts = JSON.parse(payload).input[0].content.map((part: { text: string }) =>
        JSON.parse(part.text),
      );
      expect(parts.find((part: { diagnostics?: unknown }) => part.diagnostics).diagnostics).toEqual(
        [{ message: "Warning", start: 0, end: 3, severity: 1 }],
      );
      expect(payload).not.toContain("private message");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("restarts an in-flight automatic request after changed diagnostics settle and ignores its late result", async () => {
    vi.useFakeTimers();
    const h = setup();
    let release!: (value: { start: number; end: number; text: string }) => void;
    const request = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue({ start: 3, end: 3, text: "fresh" });
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, { request });
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(request).toHaveBeenCalledOnce();
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        { range, severity: 0 },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(200);
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        { range, severity: 1 },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(299);
      expect(request).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      release({ start: 3, end: 3, text: "stale" });
      await vi.advanceTimersByTimeAsync(500);
      expect(request).toHaveBeenCalledTimes(2);
      const items = await h.inlineProvider.provideInlineCompletionItems(
        h.document,
        h.editor.selection.active,
        {},
        {},
      );
      expect(items.map((item: { insertText: string }) => item.insertText)).toContain("fresh");
      expect(items.map((item: { insertText: string }) => item.insertText)).not.toContain("stale");
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("compares unknown-severity diagnostics safely at UTF-16 surrogate boundaries", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.settings.contextBefore = 1;
    h.settings.contextAfter = 1;
    const cursor = { line: 0, character: 2 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
      { range, severity: 99 },
    ] as unknown as VSCode.Diagnostic[]);
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      await vi.advanceTimersByTimeAsync(200);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(100);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("does not reset pending typing on a duplicate diagnostic projection", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
      { range, severity: 0, message: "first" },
    ] as VSCode.Diagnostic[]);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      await vi.advanceTimersByTimeAsync(200);
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        { range, severity: 0, message: "changed private text" },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(99);
      expect(request).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["idle", "manual", "disabled", "excluded"] as const)(
    "does not start automatic recovery for %s work",
    async (state) => {
      vi.useFakeTimers();
      const h = setup();
      const request = vi.fn().mockResolvedValue(undefined);
      if (state === "disabled") h.settings.enabled = false;
      if (state === "excluded") h.settings.exclusions = ["**"];
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        if (state === "manual") await session.trigger("manual");
        if (state === "disabled" || state === "excluded") {
          h.document.text = "b😀bc";
          h.document.version++;
          h.changes.fire({
            document: h.document,
            contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
          });
        }
        const before = request.mock.calls.length;
        const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          { range, severity: 0 },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        await vi.advanceTimersByTimeAsync(1000);
        expect(request).toHaveBeenCalledTimes(before);
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(["selection", "credentials", "disabled", "manual"] as const)(
    "does not resurrect diagnostic recovery after %s changes",
    async (change) => {
      vi.useFakeTimers();
      const h = setup();
      const request = vi.fn().mockResolvedValue(undefined);
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        h.document.text = "b😀bc";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
        });
        const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          { range, severity: 0 },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        if (change === "selection") {
          const moved = { line: 0, character: 4 };
          h.editor.selection = { active: moved, start: moved, end: moved };
          h.selection.fire({ textEditor: h.editor });
        } else if (change === "manual") {
          await session.trigger("manual");
        } else {
          if (change === "credentials") h.settings.apiKey = "";
          else h.settings.enabled = false;
          h.configuration.fire({ affectsConfiguration: () => true });
        }
        const count = request.mock.calls.length;
        await vi.advanceTimersByTimeAsync(1000);
        expect(request).toHaveBeenCalledTimes(count);
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("does not delay typing work when diagnostics change for an unrelated URI", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      await vi.advanceTimersByTimeAsync(150);
      h.diagnosticsChanged.fire({ uris: [{ toString: () => "file:///unrelated.ts" }] });
      await vi.advanceTimersByTimeAsync(149);
      expect(request).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("does not revive pending typing work after diagnostics change when suggestions become disabled", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      h.settings.enabled = false;
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("does not read related documents on selection change with suggestions disabled", () => {
    const h = setup();
    h.settings.enabled = false;
    const related = {
      uri: {
        scheme: "file",
        fsPath: `${process.cwd()}/src/history/index.ts`,
        toString: () => pathToFileURL(`${process.cwd()}/src/history/index.ts`).toString(),
      },
      languageId: "typescript",
      getText: vi.fn().mockReturnValue("related"),
    };
    (h.api.workspace.textDocuments as unknown as object[]).push(related);
    const session = createExtensionSession(h.api, h.context);
    try {
      related.getText.mockClear();
      const moved = { line: 0, character: 4 };
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      expect(related.getText).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  it("keeps the original typing deadline through repeated active diagnostic changes", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      await vi.advanceTimersByTimeAsync(100);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(100);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(99);
      expect(request).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(300);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("does not request solely because active diagnostics change", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("does not read related context on selection when the editor is unfocused", () => {
    const h = setup();
    h.api.window.state = { focused: false, active: false };
    const uriText = vi.fn(() => pathToFileURL(`${process.cwd()}/src/history/index.ts`).toString());
    const related = {
      uri: { scheme: "file", fsPath: `${process.cwd()}/src/history/index.ts`, toString: uriText },
      languageId: "typescript",
      getText: vi.fn().mockReturnValue("related"),
    };
    (h.api.workspace.textDocuments as unknown as object[]).push(related);
    const session = createExtensionSession(h.api, h.context);
    try {
      related.getText.mockClear();
      uriText.mockClear();
      const moved = { line: 0, character: 4 };
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      expect(uriText).not.toHaveBeenCalled();
      expect(related.getText).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  it("does not restore a typing timer when diagnostic invalidation reentrantly changes the cursor", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      expect(session.publish(session.snapshot()!, { start: 0, end: 1, text: "c" })).toBe(true);
      const reentered = vi.fn();
      vi.mocked(h.api.commands.executeCommand).mockImplementation((command, ...args) => {
        if (command === "setContext" && args[1] === false) {
          reentered();
          const changed = { line: 0, character: 4 };
          h.editor.selection = { active: changed, start: changed, end: changed };
        }
        return Promise.resolve(undefined);
      });
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: 0,
        },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      expect(reentered).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(300);
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["during clear", "during eligibility"] as const)(
    "does not restore a typing timer after a nested dismissal %s",
    async (timing) => {
      vi.useFakeTimers();
      const h = setup();
      const request = vi.fn().mockResolvedValue(undefined);
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        h.document.text = "b😀bc";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
        });
        expect(session.publish(session.snapshot()!, { start: 0, end: 1, text: "c" })).toBe(true);
        const nested = vi.fn();
        let armed = false;
        vi.mocked(h.api.commands.executeCommand).mockImplementation((command, ...args) => {
          if (
            command === "setContext" &&
            args[1] === false &&
            !armed &&
            nested.mock.calls.length === 0
          ) {
            armed = true;
            if (timing === "during clear") {
              nested();
              h.commands.get("openaiNextEdit.dismissSuggestion")!();
            }
          }
          return Promise.resolve(undefined);
        });
        const getConfiguration = h.api.workspace.getConfiguration;
        h.api.workspace.getConfiguration = ((...args: Parameters<typeof getConfiguration>) => {
          const config = getConfiguration(...args);
          const get = config.get.bind(config);
          return {
            ...config,
            get: (key: string, fallback: unknown) => {
              if (
                timing === "during eligibility" &&
                armed &&
                key === "enabled" &&
                nested.mock.calls.length === 0
              ) {
                nested();
                h.commands.get("openaiNextEdit.dismissSuggestion")!();
              }
              return get(key, fallback);
            },
          } as VSCode.WorkspaceConfiguration;
        }) as typeof getConfiguration;
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 0,
          },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        expect(nested).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(300);
        expect(request).not.toHaveBeenCalled();
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("does not restore a typing timer after a reentrant manual no-edit request", async () => {
    vi.useFakeTimers();
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      expect(session.publish(session.snapshot()!, { start: 0, end: 1, text: "c" })).toBe(true);
      let manual: Promise<void> | undefined;
      vi.mocked(h.api.commands.executeCommand).mockImplementation((command, ...args) => {
        if (command === "setContext" && args[1] === false && !manual)
          manual = session.trigger("manual");
        return Promise.resolve(undefined);
      });
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: 0,
        },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      expect(manual).toBeDefined();
      await manual;
      expect(request).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(300);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("compares active diagnostics against the current cursor rather than a speculative target", async () => {
    const h = setup();
    h.settings.contextBefore = 1;
    h.settings.contextAfter = 1;
    h.document.text = "a\nnext";
    const cursor = { line: 0, character: 1 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const range = { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } };
    vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
      { range, severity: 0 },
    ] as VSCode.Diagnostic[]);
    let entered!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {
      entered = resolve;
    });
    let finish!: () => void;
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
      .mockImplementationOnce((_snapshot, signal) => {
        entered(signal);
        return new Promise((resolve) => {
          finish = () => resolve(undefined);
        });
      });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      const signal = await started;
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      expect(signal.aborted).toBe(false);
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        { range, severity: 1 },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      expect(signal.aborted).toBe(true);
      finish();
    } finally {
      session.dispose();
    }
  });

  it.each(["before", "after"] as const)(
    "keeps a newer typing timer when remainder publication reenters document change with caret moved %s",
    async (timing) => {
      vi.useFakeTimers();
      const h = setup();
      const initial = { line: 0, character: 3 },
        moved = { line: 0, character: 4 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const request = vi
        .fn()
        .mockResolvedValueOnce({ start: 3, end: 3, text: "next" })
        .mockResolvedValue(undefined);
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        await session.trigger("manual");
        h.document.text = "a😀nbc";
        h.document.version++;
        let reentered = false;
        vi.mocked(h.api.commands.executeCommand).mockImplementation((command) => {
          if (command === "editor.action.inlineSuggest.trigger" && !reentered) {
            reentered = true;
            h.document.text = "a😀nXbc";
            h.document.version++;
            h.changes.fire({
              document: h.document,
              contentChanges: [{ rangeOffset: 4, rangeLength: 0, text: "X" }],
            });
          }
          return Promise.resolve(undefined);
        });
        if (timing === "before") h.editor.selection = { active: moved, start: moved, end: moved };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "n" }],
        });
        if (timing === "after") {
          h.editor.selection = { active: moved, start: moved, end: moved };
          h.selection.fire({ textEditor: h.editor });
        }
        expect(reentered).toBe(true);
        await vi.advanceTimersByTimeAsync(300);
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[1][0].text).toBe("a😀nXbc");
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("does not revive a canceled typing timer when diagnostics change after deferred remainder reuse", async () => {
    vi.useFakeTimers();
    const h = setup();
    const initial = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: initial, start: initial, end: initial };
    const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "next" });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      h.document.text = "a😀nbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "n" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        moved,
        {},
        { isCancellationRequested: false },
      );
      expect(items).toHaveLength(1);
      expect(items[0].insertText).toBe("ext");
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: 0,
        },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("observes sanitized manual lifecycle events with a consistent monotonic scope", async () => {
    const h = setup();
    h.document.text = "private-source";
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 0, end: 1, text: "private-edit" }),
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      expect(events.map((event) => event.stage)).toEqual(
        expect.arrayContaining(["eligibility", "validation", "provider-handoff"]),
      );
      expect(
        events.every(
          (event) =>
            event.scopeKind === "manual" &&
            event.requestId === events[0].requestId &&
            event.scopeStartedAtMs === events[0].scopeStartedAtMs,
        ),
      ).toBe(true);
      for (const event of events) {
        expect(event.observedAtMs).toBeGreaterThanOrEqual(event.scopeStartedAtMs);
        expect(event.elapsedMs).toBeGreaterThanOrEqual(0);
      }
      expect(events.some((event) => event.stage === "request-start")).toBe(false);
      expect(events.some((event) => event.stage === "displayed")).toBe(false);
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain("private-source");
      expect(serialized).not.toContain("private-edit");
      expect(serialized).not.toContain(h.document.uri.toString());
      expect(serialized).not.toContain("test-key");
    } finally {
      session.dispose();
    }
  });

  it.each(["throw", "reject"] as const)(
    "isolates an observer that %ss without breaking requests",
    async (failure) => {
      const h = setup();
      const request = vi.fn().mockResolvedValue(undefined);
      const observer = vi.fn(() => {
        if (failure === "throw") throw new Error("observer failed");
        return Promise.reject(new Error("observer failed"));
      });
      const session = createExtensionSession(h.api, h.context, {
        request,
        observeDiagnostic: observer,
      });
      try {
        await expect(session.trigger("manual")).resolves.toBeUndefined();
        expect(request).toHaveBeenCalledOnce();
        expect(observer).toHaveBeenCalled();
        await Promise.resolve();
      } finally {
        session.dispose();
      }
    },
  );

  it("identifies an automatic controlled no-edit scope without a fabricated dispatch or handoff", async () => {
    const h = setup();
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: async () => undefined,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("automatic");
      expect(events).toContainEqual(
        expect.objectContaining({
          scopeKind: "automatic",
          stage: "eligibility",
          reason: "eligible",
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ scopeKind: "automatic", stage: "validation", reason: "no-edit" }),
      );
      expect(
        events.some(
          (event) => event.stage === "request-start" || event.stage === "provider-handoff",
        ),
      ).toBe(false);
    } finally {
      session.dispose();
    }
  });

  it("observes the real dispatch timestamp even when it is delivered after a delayed response", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.document.text = "const value = ";
    const cursor = { line: 0, character: h.document.text.length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    let entered!: () => void, resolve!: (response: Response) => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        entered();
        return new Promise<Response>((done) => {
          resolve = done;
        });
      }),
    );
    const seen: { event: any; deliveredAt: number }[] = [];
    const session = createExtensionSession(h.api, h.context, {
      observeDiagnostic: (event) => {
        seen.push({ event, deliveredAt: performance.now() });
      },
    });
    try {
      const work = session.trigger("manual");
      await started;
      await vi.advanceTimersByTimeAsync(125);
      resolve(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: "const value = 42",
                  },
                ],
              },
            ],
          }),
        ),
      );
      await work;
      const dispatch = seen.find(({ event }) => event.stage === "request-start")!;
      const response = seen.find(({ event }) => event.stage === "response-usable")!;
      expect(dispatch.event.scopeKind).toBe("manual");
      expect(dispatch.event.requestId).toBe(response.event.requestId);
      expect(response.event.observedAtMs - dispatch.event.observedAtMs).toBeGreaterThanOrEqual(125);
      expect(dispatch.deliveredAt - dispatch.event.observedAtMs).toBeGreaterThanOrEqual(125);
      expect(dispatch.event.requestCount).toBe(1);
      expect(seen.some(({ event }) => event.stage === "displayed")).toBe(false);
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each(["hit", "changed context"] as const)(
    "correlates only a genuine speculative %s with its producer scope",
    async (scenario) => {
      const h = setup();
      h.document.text = "a\nnext";
      const related = {
        uri: {
          scheme: "file",
          fsPath: `${process.cwd()}/src/history/index.ts`,
          toString: () => pathToFileURL(`${process.cwd()}/src/history/index.ts`).toString(),
        },
        languageId: "typescript",
        text: "related",
        positionAt(offset: number) {
          return { line: 0, character: Math.min(offset, this.text.length) };
        },
        getText() {
          return this.text;
        },
      };
      (h.api.workspace.textDocuments as unknown as object[]).push(related);
      const cursor = { line: 0, character: 1 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      let entered!: () => void;
      const started = new Promise<void>((done) => {
        entered = done;
      });
      const request = vi
        .fn()
        .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
        .mockImplementationOnce(async () => {
          entered();
          return { start: 3, end: 7, text: "later" };
        })
        .mockResolvedValue(undefined);
      const events: any[] = [];
      const session = createExtensionSession(h.api, h.context, {
        request,
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        await started;
        await new Promise<void>((done) => setImmediate(done));
        if (scenario === "changed context") related.text = "changed";
        const target = { line: 1, character: 0 };
        h.editor.selection = { active: target, start: target, end: target };
        await session.trigger("automatic");
        const producer = events.find(
          (event) => event.scopeKind === "speculative" && event.stage === "anticipation",
        );
        expect(producer).toBeDefined();
        const lookup = events.findLast(
          (event) => event.scopeKind === "automatic" && event.stage === "anticipation",
        );
        expect(lookup.reason).toBe(scenario === "hit" ? "reused" : "cache-miss");
        if (scenario === "hit") {
          expect(lookup.relatedRequestId).toBe(producer.requestId);
          expect(request).toHaveBeenCalledTimes(2);
        } else {
          expect(lookup).not.toHaveProperty("relatedRequestId");
          expect(request).toHaveBeenCalledTimes(3);
        }
      } finally {
        session.dispose();
      }
    },
  );

  it("observes one invalidation for canceled in-flight work without a handoff", async () => {
    const h = setup();
    let entered!: () => void;
    let finish!: (edit: undefined) => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: () => {
        entered();
        return new Promise((done) => {
          finish = done;
        });
      },
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      const work = session.trigger("manual");
      await started;
      h.selection.fire({ textEditor: h.editor });
      h.selection.fire({ textEditor: h.editor });
      finish(undefined);
      await work;
      const eligibility = events.find((event) => event.stage === "eligibility");
      const invalidations = events.filter(
        (event) => event.stage === "invalidation" && event.requestId === eligibility.requestId,
      );
      expect(invalidations).toHaveLength(1);
      expect(invalidations[0]).toMatchObject({ reason: "cancelled", cause: "selection-change" });
      expect(h.appendOutputLine.mock.calls.map(([line]) => line)).toContainEqual(
        expect.stringMatching(/stage=invalidation\b.*\bcause=selection-change\b/),
      );
      expect(events.some((event) => event.stage === "provider-handoff")).toBe(false);
    } finally {
      session.dispose();
    }
  });

  it("requests a fresh inline completion after moving into an unfinished function body", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.document.text = "function sayHello() {\n  \n}";
    const initial = { line: 0, character: 21 };
    h.editor.selection = { active: initial, start: initial, end: initial };
    const body = { line: 1, character: 2 };
    const offset = h.document.offsetAt(body);
    let release!: (value: { start: number; end: number; text: string }) => void;
    const request = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue({ start: offset, end: offset, text: 'console.log("hello");' });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      const pending = session.trigger("manual");
      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenCalledOnce();
      h.editor.selection = { active: body, start: body, end: body };
      h.selection.fire({ textEditor: h.editor });
      h.selection.fire({ textEditor: h.editor });
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).toHaveBeenCalledTimes(2);
      h.selection.fire({ textEditor: h.editor });
      release({ start: offset, end: offset, text: "stale" });
      await pending;
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).toHaveBeenCalledTimes(2);
      const items = await h.inlineProvider.provideInlineCompletionItems(h.document, body, {}, {});
      expect(items.map((item: { insertText: string }) => item.insertText)).toContain(
        'console.log("hello");',
      );
      expect(items.map((item: { insertText: string }) => item.insertText)).not.toContain("stale");
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("requests independent FIM after an automatic next edit would delete unfinished work", async () => {
    vi.useFakeTimers();
    const h = setup();
    const before = "const count = 1;\nfunction sayHello() {\n  todo();\n}";
    const after = before.replace("1", "2");
    h.document.text = before;
    const cursor = { line: 0, character: "const count = 2".length };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const response = (text: string) =>
      new Response(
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
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        response(
          JSON.stringify({
            edits: [
              {
                kind: "edit",
                anchor: after,
                occurrence: 0,
                replacement: "const count = 2;\nfunction sayHello() {\n  \n}",
              },
            ],
          }),
        ),
      )
      .mockResolvedValueOnce(response("const count = 2 + 1;"));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      h.document.text = after;
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: before.indexOf("1"), rangeLength: 1, text: "2" }],
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledTimes(2);
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      expect(items.map((item: { insertText: string }) => item.insertText)).toContain(" + 1");
      expect(h.document.text).toBe(after);
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each([
    "document-change",
    "diagnostics-change",
    "window-focus-change",
    "configuration-change",
    "active-editor-change",
    "controls-change",
  ] as const)(
    "reports %s as the cause of an in-flight cancellation in diagnostics and Output",
    async (cause) => {
      const h = setup();
      h.document.text = "write";
      const cursor = { line: 0, character: 5 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      let entered!: () => void;
      let finish!: (value: undefined) => void;
      const started = new Promise<void>((done) => {
        entered = done;
      });
      const events: any[] = [];
      const session = createExtensionSession(h.api, h.context, {
        request: () => {
          entered();
          return new Promise((done) => {
            finish = done;
          });
        },
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        const work = session.trigger("manual");
        await started;
        if (cause === "document-change") {
          h.document.text = "write(";
          h.document.version++;
          h.changes.fire({
            document: h.document,
            contentChanges: [{ rangeOffset: 5, rangeLength: 0, text: "(" }],
          });
        } else if (cause === "diagnostics-change") {
          vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              severity: 0,
            },
          ] as VSCode.Diagnostic[]);
          h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        } else if (cause === "window-focus-change") {
          h.api.window.state = { focused: false, active: false };
          h.windowState.fire(h.api.window.state);
        } else if (cause === "configuration-change") {
          h.settings.historyRecords = 1;
          h.configuration.fire({
            affectsConfiguration: (name: string) =>
              name === "openaiNextEdit" || name === "openaiNextEdit.historyRecords",
          });
        } else if (cause === "active-editor-change") {
          h.active.fire(undefined);
        } else {
          await h.commands.get("openaiNextEdit.disable")!();
        }
        finish(undefined);
        await work;
        expect(events).toContainEqual(
          expect.objectContaining({ stage: "invalidation", reason: "cancelled", cause }),
        );
        const lines = h.appendOutputLine.mock.calls.map(([line]) => line);
        expect(lines).toContainEqual(
          expect.stringMatching(new RegExp(`stage=invalidation\\b.*\\bcause=${cause}\\b`)),
        );
        expect(lines.join("\n")).not.toContain("write");
        expect(h.document.text).toBe(cause === "document-change" ? "write(" : "write");
      } finally {
        session.dispose();
      }
    },
  );

  it("labels a precomputed publication separately without a network dispatch", async () => {
    const h = setup();
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      expect(session.publish(session.snapshot()!, { start: 0, end: 1, text: "A" })).toBe(true);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      const handoff = events.find((event) => event.stage === "provider-handoff");
      const accepted = events.find((event) => event.stage === "accepted");
      expect(handoff).toMatchObject({ scopeKind: "publication" });
      expect(accepted).toMatchObject({ scopeKind: "publication", requestId: handoff.requestId });
      expect(events.some((event) => event.stage === "request-start")).toBe(false);
    } finally {
      session.dispose();
    }
  });

  it("does not link a canceled speculative scope to a later foreground request", async () => {
    const h = setup();
    h.document.text = "a\nnext";
    const cursor = { line: 0, character: 1 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    let entered!: (signal: AbortSignal) => void,
      resolve!: (edit: { start: number; end: number; text: string }) => void;
    const started = new Promise<AbortSignal>((done) => {
      entered = done;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
      .mockImplementationOnce((_snapshot, signal) => {
        entered(signal);
        return new Promise((done) => {
          resolve = done;
        });
      })
      .mockResolvedValue(undefined);
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      const signal = await started;
      h.configuration.fire({ affectsConfiguration: () => true });
      expect(signal.aborted).toBe(true);
      resolve({ start: 3, end: 7, text: "later" });
      const target = { line: 1, character: 0 };
      h.editor.selection = { active: target, start: target, end: target };
      await session.trigger("automatic");
      const lookup = events.findLast(
        (event) => event.scopeKind === "automatic" && event.stage === "anticipation",
      );
      expect(lookup).toMatchObject({ reason: "cache-miss" });
      expect(lookup).not.toHaveProperty("relatedRequestId");
      expect(request).toHaveBeenCalledTimes(3);
      const speculative = events.find(
        (event) => event.scopeKind === "speculative" && event.stage === "anticipation",
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          scopeKind: "speculative",
          stage: "invalidation",
          requestId: speculative.requestId,
        }),
      );
    } finally {
      session.dispose();
    }
  });

  it("does not report a handoff when presentation is invalidated reentrantly", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const events: any[] = [];
    vi.mocked(h.api.commands.executeCommand).mockImplementation((command) => {
      if (command === "editor.action.inlineSuggest.trigger") {
        const moved = { line: 0, character: 4 };
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
      }
      return Promise.resolve(undefined);
    });
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      expect(events.some((event) => event.stage === "provider-handoff")).toBe(false);
      const requestId = events.find((event) => event.stage === "eligibility").requestId;
      expect(
        events.filter((event) => event.stage === "invalidation" && event.requestId === requestId),
      ).toHaveLength(1);
    } finally {
      session.dispose();
    }
  });

  it("does not label a successful native acceptance as invalidation", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      h.commands.get(item.command.command)!(...item.command.arguments);
      const accepted = events.find((event) => event.stage === "accepted");
      expect(accepted).toBeDefined();
      expect(
        events.filter(
          (event) => event.stage === "invalidation" && event.requestId === accepted.requestId,
        ),
      ).toEqual([]);
    } finally {
      session.dispose();
    }
  });

  it("observes a later invalidation when a reused preview creates a new publication cycle", async () => {
    const h = setup();
    const initial = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: initial, start: initial, end: initial };
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "next" }),
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      h.document.text = "a😀nbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "n" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        moved,
        {},
        { isCancellationRequested: false },
      );
      expect(items[0].insertText).toBe("ext");
      h.commands.get("openaiNextEdit.dismissSuggestion")!();
      const id = events.find((event) => event.stage === "eligibility").requestId;
      expect(
        events.filter((event) => event.stage === "provider-handoff" && event.requestId === id),
      ).toHaveLength(2);
      expect(
        events.filter((event) => event.stage === "invalidation" && event.requestId === id),
      ).toHaveLength(2);
    } finally {
      session.dispose();
    }
  });

  it("observes invalidation when the user closes a nonlocal edit preview", async () => {
    const h = setup();
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 0, end: 1, text: "A" }),
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      const handoff = events.find((event) => event.stage === "provider-handoff");
      expect(handoff).toBeDefined();
      const [item] = h.editProvider.provideInlineCompletionItems(
        h.document,
        h.editor.selection.active,
        {},
        { isCancellationRequested: false },
      );
      h.editProvider.handleEndOfLifetime(item, { kind: 1 });
      expect(
        events.filter(
          (event) => event.stage === "invalidation" && event.requestId === handoff.requestId,
        ),
      ).toHaveLength(1);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a😀bc");
    } finally {
      session.dispose();
    }
  });

  it.each([true, false])(
    "reports command acceptance outcome when editor edit succeeds: %s",
    async (succeeds) => {
      const h = setup();
      const cursor = { line: 0, character: 3 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      if (!succeeds) h.editor.edit = async () => false;
      const events: any[] = [];
      const session = createExtensionSession(h.api, h.context, {
        request: async () => ({ start: 3, end: 3, text: "x" }),
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        const handoff = events.find((event) => event.stage === "provider-handoff");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        const relevant = events.filter((event) => event.requestId === handoff.requestId);
        expect(relevant.filter((event) => event.stage === "accepted")).toHaveLength(
          succeeds ? 1 : 0,
        );
        expect(relevant.filter((event) => event.stage === "invalidation")).toHaveLength(
          succeeds ? 0 : 1,
        );
        expect(h.document.text).toBe(succeeds ? "a😀xbc" : "a😀bc");
      } finally {
        session.dispose();
      }
    },
  );

  it.each(["foreground", "selection"] as const)(
    "does not dispatch or link blocked speculation through %s lookup",
    async (route) => {
      const h = setup();
      h.document.text = "a\nnext";
      const cursor = { line: 0, character: 1 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      let entered!: () => void;
      const started = new Promise<void>((done) => {
        entered = done;
      });
      const request = vi
        .fn()
        .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
        .mockImplementationOnce(async () => {
          entered();
          return { start: 1, end: 2, text: "?" };
        })
        .mockResolvedValueOnce({ start: 3, end: 7, text: "later" });
      const events: any[] = [];
      const session = createExtensionSession(h.api, h.context, {
        request,
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        await started;
        await new Promise<void>((done) => setImmediate(done));
        const target = { line: 1, character: 0 };
        h.editor.selection = { active: target, start: target, end: target };
        if (route === "selection") {
          await Promise.all(h.selection.fire({ textEditor: h.editor }));
          expect(request).toHaveBeenCalledTimes(2);
        }
        await session.trigger("automatic");
        expect(request).toHaveBeenCalledTimes(route === "selection" ? 3 : 2);
        const blocked = events.find(
          (event) => event.stage === "anticipation" && event.reason === "suppressed",
        );
        expect(blocked).toBeDefined();
        expect(blocked).not.toHaveProperty("relatedRequestId");
        expect(
          events
            .filter((event) => event.requestId === blocked.requestId)
            .every((event) => event.relatedRequestId === undefined),
        ).toBe(true);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe(route === "selection" ? "a!\nlater" : "a!\nnext");
      } finally {
        session.dispose();
      }
    },
  );

  it.each(["before-response", "before-expiry"] as const)(
    "publishes a retained completion when the caret catches up %s without a notification",
    async (timing) => {
      vi.useFakeTimers();
      const { h, offset, started, finish, session } = delayedCompletionFixture();
      const moved = { line: 0, character: offset + 1 };
      try {
        const work = session.trigger("manual");
        await started;
        h.document.text += "a";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        if (timing === "before-response")
          h.editor.selection = { active: moved, start: moved, end: moved };
        finish();
        await vi.advanceTimersByTimeAsync(0);
        if (timing === "before-expiry")
          h.editor.selection = { active: moved, start: moved, end: moved };
        await vi.advanceTimersByTimeAsync(2000);
        await work;
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            moved,
            {},
            { isCancellationRequested: false },
          )[0]?.insertText,
        ).toBe("+b;");
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it("settles an in-flight completion when an insertion has no caret notification", async () => {
    vi.useFakeTimers();
    const { h, offset, initial, started, finish, session } = delayedCompletionFixture();
    try {
      const work = session.trigger("manual");
      let settled = false;
      void work.then(() => {
        settled = true;
      });
      await started;
      h.document.text += "a";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
      });
      finish();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(settled).toBe(true);
      expect(
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          initial,
          {},
          { isCancellationRequested: false },
        ),
      ).toEqual([]);
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("expires a held completion without retrying when the editor disappears during caret settlement", async () => {
    vi.useFakeTimers();
    const { h, offset, started, fetch, finish, session } = delayedCompletionFixture();
    try {
      const work = session.trigger("manual");
      const settled = vi.fn();
      void work.then(settled);
      await bounded(started);
      h.document.text += "a";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
      });
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      h.api.window.activeTextEditor = undefined;

      await vi.advanceTimersByTimeAsync(2000);
      await work;
      expect(settled).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledOnce();
      expect(h.api.commands.executeCommand).not.toHaveBeenCalledWith(
        "editor.action.inlineSuggest.trigger",
      );
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
      expect(h.document.text).toBe("const value = a");
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("discards pending insertion placement when a manual request supersedes retained typing", async () => {
    vi.useFakeTimers();
    const prefix = "const values = ";
    const { h, offset, started, fetch, response, finishRaw, session } =
      delayedCompletionFixture(prefix);
    try {
      const work = session.trigger("automatic");
      await bounded(started);
      const [, init] = fetch.mock.calls[0]!;
      h.document.text += "[]";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "[]" }],
      });
      expect(init.signal.aborted).toBe(false);

      fetch.mockResolvedValueOnce(response('{"edits":[]}'));
      await session.trigger("manual");
      expect(init.signal.aborted).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
      const second = JSON.parse(String(fetch.mock.calls[1]![1].body));
      expect(second.model).toBe(providerModule.modelForRoute("next-edit"));
      finishRaw(prefix + "[];");
      await work;

      const inside = h.document.positionAt(offset + 1);
      h.editor.selection = { active: inside, start: inside, end: inside };
      h.selection.fire({
        textEditor: h.editor,
        kind: h.api.TextEditorSelectionChangeKind.Keyboard,
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(h.inlineProvider.provideInlineCompletionItems(h.document, inside, {}, {})).toEqual([]);
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
      expect(h.document.text).toBe(prefix + "[]");
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    "before the final caret",
    "after the final caret",
    "after unrelated navigation",
    "after an intermediate mouse move",
    "after an intermediate command move",
  ] as const)(
    "handles staggered VS Code typing notifications with a response %s",
    async (timing) => {
      vi.useFakeTimers();
      const prefix = "function sayHello() {\n    ";
      const suffix = "\n}\n";
      const { h, offset, started, fetch, finish, session } = delayedCompletionFixture(
        prefix,
        false,
        suffix,
      );
      const select = (at: number, kind?: keyof typeof h.api.TextEditorSelectionChangeKind) => {
        const position = h.document.positionAt(at);
        h.editor.selection = { active: position, start: position, end: position };
        h.selection.fire({
          textEditor: h.editor,
          kind: kind && h.api.TextEditorSelectionChangeKind[kind],
        });
        return position;
      };
      const insert = (at: number, text: string) => {
        h.document.text = h.document.text.slice(0, at) + text + h.document.text.slice(at);
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: at, rangeLength: 0, text }],
        });
      };
      const insertion = 'console.log("Hello!");';
      try {
        const work = session.trigger("automatic");
        await bounded(started);
        const [, init] = fetch.mock.calls[0]!;
        expect(JSON.parse(String(init.body)).model).toBe(
          providerModule.modelForRoute("continuation"),
        );
        insert(offset, "c");
        h.changes.fire({ document: h.document, contentChanges: [] });
        insert(offset + 1, "o");
        const navigationKind =
          timing === "after an intermediate mouse move"
            ? "Mouse"
            : timing === "after an intermediate command move"
              ? "Command"
              : undefined;
        const intermediateKind =
          timing === "after the final caret" ? undefined : (navigationKind ?? "Keyboard");
        const intermediate = select(offset + 1, intermediateKind);
        expect(init.signal.aborted).toBe(navigationKind !== undefined);

        if (timing === "after unrelated navigation" || navigationKind) {
          const navigated = timing === "after unrelated navigation" ? select(0) : intermediate;
          expect(init.signal.aborted).toBe(true);
          finish(insertion);
          await work;
          expect(
            h.inlineProvider.provideInlineCompletionItems(h.document, navigated, {}, {}),
          ).toEqual([]);
          expect(h.document.text).toBe(prefix + "co" + suffix);
          return;
        }

        if (timing === "before the final caret") {
          finish(insertion);
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(h.api.commands.executeCommand).not.toHaveBeenCalledWith(
          "editor.action.inlineSuggest.trigger",
        );
        const final = select(offset + 2, "Keyboard");
        if (timing === "after the final caret") finish(insertion);
        await work;

        const items = () =>
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            h.editor.selection.active,
            {},
            {},
          );
        expect(items()).toEqual([
          expect.objectContaining({
            insertText: 'nsole.log("Hello!");',
            range: { start: final, end: final },
          }),
        ]);
        expect(init.signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1000);
        expect(fetch).toHaveBeenCalledOnce();

        select(offset + 1, "Keyboard");
        expect(items()).toEqual([]);
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
        expect(h.document.text).toBe(prefix + "co" + suffix);
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["before", "a"],
    ["after", "a"],
    ["before", "z"],
    ["after", "z"],
  ] as const)("retains pending FIM through diagnostics %s typing %s", async (timing, typed) => {
    vi.useFakeTimers();
    const { h, offset, started, fetch, finish, session } = delayedCompletionFixture();
    const moved = { line: 0, character: offset + 1 };
    const changeDiagnostics = () => {
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: 0,
        },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
    };
    try {
      const work = session.trigger("manual");
      await started;
      if (timing === "before") changeDiagnostics();
      h.document.text += typed;
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: typed }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      if (timing === "after") changeDiagnostics();
      finish();
      await work;
      await vi.advanceTimersByTimeAsync(1000);
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        moved,
        {},
        { isCancellationRequested: false },
      );
      expect(items.map((item: { insertText: string }) => item.insertText)).toEqual([
        typed === "a" ? "+b;" : "fresh;",
      ]);
      expect(fetch).toHaveBeenCalledTimes(typed === "a" ? 1 : 2);
      if (typed === "z") {
        const request = JSON.parse(String(fetch.mock.calls[1]![1].body));
        expect(JSON.parse(request.input)).toMatchObject({ before: "const value = z", after: "" });
      }
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("retains pending FIM when batched diagnostics arrive between document and caret events", async () => {
    vi.useFakeTimers();
    const { h, offset, started, fetch, finish, session } = delayedCompletionFixture();
    const moved = { line: 0, character: offset + 1 };
    try {
      const work = session.trigger("manual");
      await started;
      h.document.text += "a";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
      });
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: 0,
        },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({
        uris: [h.document.uri, h.api.Uri.parse("file:///unrelated.ts")],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      finish();
      await work;
      await vi.advanceTimersByTimeAsync(1000);
      expect(
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          moved,
          {},
          { isCancellationRequested: false },
        )[0]?.insertText,
      ).toBe("+b;");
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each([
    ["typescript", "  process.stdout", ".", ".write(value);", "write(value);"],
    [
      "typescript",
      "  process.stdout",
      ".",
      ".process.stdout.write(value);",
      "process.stdout.write(value);",
    ],
    ["typescript", "  process.stdout", ".wr", ".write(value);", "ite(value);"],
    ["typescript", "  node", ".", ".node.child", "node.child"],
    ["typescript", "  42", ".", "..toString()", ".toString()"],
    ["typescript", "const values = [", ".", "...items];", "..items];"],
    ["rust", "fn f() { let range = start", ".", "..end; }", ".end; }"],
    ["typescript", "const text = `\nprocess.stdout", ".", "..example`", ".example`"],
    ["typescript", "const text = `done`;\nprocess.stdout", ".", ".write(value);", "write(value);"],
    [
      "typescript",
      'const text = `hello ${name}\n"quoted"`;\nprocess.stdout',
      ".",
      ".write(value);",
      "write(value);",
    ],
  ])(
    "reconciles delayed %s completion %s after typing %s with response %s",
    async (language, prefix, typed, response, remainder) => {
      vi.useFakeTimers();
      const { h, offset, started, fetch, finish, session } = delayedCompletionFixture(prefix, true);
      h.document.languageId = language;
      try {
        const work = session.trigger("manual");
        await started;
        h.document.text += typed;
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: typed }],
        });
        const moved = h.document.positionAt(offset + typed.length);
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        finish(response);
        await vi.advanceTimersByTimeAsync(0);
        await work;
        const items = h.inlineProvider.provideInlineCompletionItems(
          h.document,
          moved,
          {},
          { isCancellationRequested: false },
        );
        expect(items.map((item: { insertText: string }) => item.insertText)).toEqual([remainder]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(fetch).toHaveBeenCalledOnce();
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        expect(h.document.text).toBe(prefix + typed + remainder);
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["automatic", "continuation"],
    ["manual", "next-edit"],
  ] as const)("routes %s identifier typing to %s", async (kind, route) => {
    const h = setup();
    h.document.text = "const value = proces;";
    const offset = h.document.text.indexOf("proces") + "proces".length;
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: async () => undefined,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      h.document.text = "const value = process;";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "s" }],
      });
      const position = h.document.positionAt(offset + 1);
      h.editor.selection = { active: position, start: position, end: position };
      h.selection.fire({ textEditor: h.editor });
      await session.trigger(kind);
      expect(events).toContainEqual(
        expect.objectContaining({ stage: "routing", scopeKind: kind, route }),
      );
    } finally {
      session.dispose();
    }
  });

  it("automatically previews a continuation after typing a member dot in an initializer", async () => {
    vi.useFakeTimers();
    const prefix = "const stream = process";
    const { h, offset, started, fetch, finish, session } = delayedCompletionFixture(prefix);
    try {
      h.document.text += ".";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "." }],
      });
      const position = h.document.positionAt(offset + 1);
      h.editor.selection = { active: position, start: position, end: position };
      h.selection.fire({ textEditor: h.editor });
      await vi.advanceTimersByTimeAsync(300);
      await started;
      finish("stdout.write(value);");
      await vi.advanceTimersByTimeAsync(0);
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      );
      expect(items.map((item: { insertText: string }) => item.insertText)).toEqual([
        "stdout.write(value);",
      ]);
      expect(h.appendOutputLine.mock.calls.map(([line]) => line)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^request=\d+ stage=routing route=continuation elapsedMs=\d+$/),
        ]),
      );
      expect(fetch).toHaveBeenCalledOnce();
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      expect(h.document.text).toBe(prefix + ".stdout.write(value);");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: "copied branch and following assignment",
      insertion: "if (messageOf(error)) {\n      process.exitCode = 1;\n    }",
      visible: false,
    },
    { name: "new branch body", insertion: "console.error(error);", visible: true },
  ])("handles a $name in a blank line completion", async ({ insertion, visible }) => {
    const outerPrefix = "function handle(error: unknown) {\n";
    const before = "  if(messageOf(error)) {\n    ";
    const after = "\n  }\n  process.exitCode = 1;";
    const outerSuffix = "\n}\n";
    const { h, initial, started, fetch, finishRaw, session } = delayedCompletionFixture(
      outerPrefix + before,
      false,
      after + outerSuffix,
    );
    try {
      const work = session.trigger("automatic");
      await bounded(started);
      const request = JSON.parse(String(fetch.mock.calls[0]![1].body));
      expect(request.model).toBe(providerModule.modelForRoute("continuation"));
      expect(JSON.parse(request.input)).toEqual({
        languageId: "typescript",
        prefix: outerPrefix,
        before,
        after,
        suffix: outerSuffix,
      });
      finishRaw(before + insertion + after);
      await work;
      const items = h.inlineProvider.provideInlineCompletionItems(h.document, initial, {}, {});
      if (visible) {
        expect(items).toEqual([
          expect.objectContaining({
            insertText: insertion,
            range: { start: initial, end: initial },
          }),
        ]);
      } else {
        expect(items).toEqual([]);
        expect(h.appendOutputLine.mock.calls.map(([line]) => line)).toContainEqual(
          expect.stringMatching(/stage=validation\b.*\breason=invalid-response\b/),
        );
      }
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(visible);
      expect(h.document.text).toBe(
        outerPrefix + before + (visible ? insertion : "") + after + outerSuffix,
      );
    } finally {
      session.dispose();
    }
  });

  it("rejects the unanchored deadline reply after automatic typing on a new line", async () => {
    vi.useFakeTimers();
    const outerPrefix = "  const deadline = Date.now() + timeout;\n";
    const suffix = "\n  while (Date.now() < deadline) {\n  }";
    const { h, offset, started, fetch, finishRaw, session } = delayedCompletionFixture(
      outerPrefix + "  dea",
      false,
      suffix,
    );
    try {
      h.document.text = outerPrefix + "  dead" + suffix;
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "d" }],
      });
      const position = h.document.positionAt(offset + 1);
      h.editor.selection = { active: position, start: position, end: position };
      h.selection.fire({ textEditor: h.editor });
      await vi.advanceTimersByTimeAsync(300);
      await bounded(started);
      const request = JSON.parse(String(fetch.mock.calls[0]![1].body));
      expect(request.model).toBe(providerModule.modelForRoute("continuation"));
      expect(JSON.parse(request.input)).toEqual({
        languageId: "typescript",
        prefix: outerPrefix,
        before: "  dead",
        after: "",
        suffix,
      });
      finishRaw("eadline = Date.now() + timeout;");
      await vi.advanceTimersByTimeAsync(0);
      expect(h.appendOutputLine.mock.calls.map(([line]) => line)).toContainEqual(
        expect.stringMatching(/stage=validation\b.*\breason=invalid-response\b/),
      );
      expect(h.api.commands.executeCommand).not.toHaveBeenCalledWith(
        "editor.action.inlineSuggest.trigger",
      );
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
      expect(h.document.text).toBe(outerPrefix + "  dead" + suffix);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("hands off and natively accepts only line when ead was typed during the deadline request", async () => {
    vi.useFakeTimers();
    const { h, offset, started, fetch, finishRaw, session } = delayedCompletionFixture(
      "  ",
      false,
      "\nwhile (Date.now() < deadline) {}",
    );
    const applyTyping = (at: number, text: string) => {
      h.document.text = h.document.text.slice(0, at) + text + h.document.text.slice(at);
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: at, rangeLength: 0, text }],
      });
      const position = h.document.positionAt(at + text.length);
      h.editor.selection = { active: position, start: position, end: position };
      h.selection.fire({ textEditor: h.editor });
      return position;
    };
    try {
      applyTyping(offset, "d");
      await vi.advanceTimersByTimeAsync(300);
      await bounded(started);
      const request = JSON.parse(String(fetch.mock.calls[0]![1].body));
      expect(JSON.parse(request.input)).toMatchObject({ before: "  d", after: "" });

      const position = applyTyping(offset + 1, "ead");
      expect(fetch.mock.calls[0]![1].signal.aborted).toBe(false);
      finishRaw("  deadline");
      await vi.advanceTimersByTimeAsync(0);

      const [item] = h.inlineProvider.provideInlineCompletionItems(h.document, position, {}, {});
      expect(item.insertText).toBe("line");
      expect(item.range).toEqual({ start: position, end: position });
      expect(item.command.arguments).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledOnce();

      applyTyping(offset + "dead".length, item.insertText);
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(h.document.text).toBe("  deadline\nwhile (Date.now() < deadline) {}");
      expect(h.appendOutputLine.mock.calls.map(([line]) => line)).toContainEqual(
        expect.stringMatching(/stage=accepted\b/),
      );
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("previews and accepts a fresh completion after an existing member dot", async () => {
    const prefix =
      'const message = `hello ${JSON.stringify({ status: state })}\n"quoted"`;\n  process.';
    const { h, started, finish, session } = delayedCompletionFixture(prefix, true);
    try {
      const work = session.trigger("manual");
      await started;
      finish("stdout.write(value);\n");
      await work;
      const position = h.document.positionAt(prefix.length);
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      );
      expect(items.map((item: { insertText: string }) => item.insertText)).toEqual([
        "stdout.write(value);\n",
      ]);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe(prefix + "stdout.write(value);\n");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each(["selection", "configuration"] as const)(
    "observes queued cancellation before context starts from %s",
    async (cause) => {
      const h = setup();
      const request = vi.fn().mockResolvedValue(undefined);
      const events: any[] = [];
      const session = createExtensionSession(h.api, h.context, {
        request,
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        const work = session.trigger("manual");
        const eligibility = events.find((event) => event.stage === "eligibility");
        expect(eligibility).toBeDefined();
        if (cause === "selection") h.selection.fire({ textEditor: h.editor });
        else h.configuration.fire({ affectsConfiguration: () => true });
        await work;
        expect(
          events.filter(
            (event) => event.stage === "invalidation" && event.requestId === eligibility.requestId,
          ),
        ).toHaveLength(1);
        expect(
          events.some(
            (event) => event.stage === "request-start" || event.stage === "provider-handoff",
          ),
        ).toBe(false);
        expect(request).not.toHaveBeenCalled();
      } finally {
        session.dispose();
      }
    },
  );

  it("uses one observer scope for coalesced concurrent identical triggers", async () => {
    const h = setup();
    let entered!: () => void, finish!: (value: undefined) => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const events: any[] = [];
    const request = vi.fn(() => {
      entered();
      return new Promise<undefined>((done) => {
        finish = done;
      });
    });
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      const first = session.trigger("manual");
      const second = session.trigger("manual");
      await started;
      expect(request).toHaveBeenCalledOnce();
      finish(undefined);
      await Promise.all([first, second]);
      const eligibility = events.filter((event) => event.stage === "eligibility");
      expect(eligibility).toHaveLength(1);
      expect(events.filter((event) => event.stage === "validation")).toEqual([
        expect.objectContaining({ requestId: eligibility[0].requestId }),
      ]);
    } finally {
      session.dispose();
    }
  });

  it.each(["unfocused", "read-only", "too large"] as const)(
    "reports %s editor as ineligible without claiming an abstention",
    async (state) => {
      const h = setup();
      if (state === "unfocused") h.api.window.state = { focused: false, active: false };
      if (state === "read-only") h.filesystem.writable = false;
      if (state === "too large")
        h.document.text = fixtureAscii(1_000_001, "extension-large-active-document");
      const request = vi.fn().mockResolvedValue(undefined);
      const events: any[] = [];
      const session = createExtensionSession(h.api, h.context, {
        request,
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        expect(events).toContainEqual(
          expect.objectContaining({
            scopeKind: "manual",
            stage: "eligibility",
            reason: "ineligible",
          }),
        );
        expect(request).not.toHaveBeenCalled();
        expect(
          events.some(
            (event) =>
              event.stage === "request-start" ||
              event.stage === "provider-handoff" ||
              (event.stage === "validation" && event.reason === "no-edit"),
          ),
        ).toBe(false);
      } finally {
        session.dispose();
      }
    },
  );

  it.each(["no-edit", "invalid-response", "refusal", "suppressed"] as const)(
    "reports speculative %s without a false cancellation",
    async (outcome) => {
      const h = setup();
      h.document.text = "a\nnext";
      const cursor = { line: 0, character: 1 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const envelope = (content: object) =>
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              { type: "message", role: "assistant", status: "completed", content: [content] },
            ],
          }),
        );
      const first = envelope({
        type: "output_text",
        text: JSON.stringify({
          edits: [{ kind: "edit", anchor: "a", occurrence: 0, replacement: "a!" }],
        }),
      });
      const second =
        outcome === "refusal"
          ? envelope({ type: "refusal", refusal: "no" })
          : envelope({
              type: "output_text",
              text:
                outcome === "no-edit"
                  ? '{"edit":null}'
                  : outcome === "suppressed"
                    ? JSON.stringify({
                        edit: {
                          kind: "edit",
                          anchor: "next",
                          occurrence: 0,
                          replacement: "next",
                        },
                      })
                    : "invalid json",
            });
      let entered!: () => void;
      const started = new Promise<void>((done) => {
        entered = done;
      });
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(first)
        .mockImplementationOnce(async () => {
          entered();
          return second;
        });
      vi.stubGlobal("fetch", fetch);
      const events: any[] = [];
      const session = createExtensionSession(h.api, h.context, {
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        await started;
        await new Promise<void>((done) => setImmediate(done));
        const spec = events.filter((event) => event.scopeKind === "speculative");
        expect(spec).toContainEqual(
          expect.objectContaining({ stage: "validation", reason: outcome }),
        );
        expect(
          spec.some((event) => event.stage === "invalidation" && event.reason === "cancelled"),
        ).toBe(false);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toMatchObject({
          model: providerModule.modelForRoute("next-edit"),
          service_tier: "fast",
        });
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([true, false])(
    "reports a reentrant native acknowledgment correctly when it succeeds: %s",
    async (succeeds) => {
      const h = setup();
      const cursor = { line: 0, character: 3 },
        moved = { line: 0, character: 4 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const events: any[] = [];
      let acknowledged = false;
      let observerFailure: unknown;
      const session = createExtensionSession(h.api, h.context, {
        request: async () => ({ start: 3, end: 3, text: "x" }),
        observeDiagnostic: (event) => {
          events.push(event);
          if (event.stage !== "provider-handoff" || acknowledged) return;
          acknowledged = true;
          try {
            const [item] = h.inlineProvider.provideInlineCompletionItems(
              h.document,
              cursor,
              {},
              { isCancellationRequested: false },
            );
            h.document.text = "a😀xbc";
            h.document.version++;
            h.changes.fire({
              document: h.document,
              contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
            });
            if (succeeds) {
              h.editor.selection = { active: moved, start: moved, end: moved };
              h.selection.fire({ textEditor: h.editor });
            }
            h.commands.get(item.command.command)!(...item.command.arguments);
          } catch (error) {
            observerFailure = error;
          }
        },
      });
      try {
        await session.trigger("manual");
        expect(acknowledged).toBe(true);
        expect(observerFailure).toBeUndefined();
        const id = events.find((event) => event.stage === "eligibility").requestId;
        const scoped = h.contentProvider
          .provideTextDocumentContent()
          .split("\n")
          .map((line: string) => JSON.parse(line))
          .filter((event: { requestId: number }) => event.requestId === id) as SessionObservation[];
        expect(scoped.filter((event) => event.stage === "accepted")).toHaveLength(succeeds ? 1 : 0);
        expect(scoped.filter((event) => event.stage === "invalidation")).toHaveLength(
          succeeds ? 0 : 1,
        );
        if (succeeds)
          expect(
            scoped.some((event) => event.stage === "invalidation" && event.reason === "cancelled"),
          ).toBe(false);
      } finally {
        session.dispose();
      }
    },
  );

  it.each(["invalid-response", "refusal"] as const)(
    "reports %s from speculative continuation",
    async (reason) => {
      const h = setup();
      h.settings.intelliSenseShortlist = false;
      h.document.text = "a\n  ";
      const cursor = { line: 0, character: 1 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const envelope = (content: object) =>
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              { type: "message", role: "assistant", status: "completed", content: [content] },
            ],
          }),
        );
      const first = envelope({
        type: "output_text",
        text: JSON.stringify({
          edits: [{ kind: "edit", anchor: "a", occurrence: 0, replacement: "a!" }],
        }),
      });
      const second =
        reason === "refusal"
          ? envelope({ type: "refusal", refusal: "no" })
          : envelope({
              type: "output_text",
              text: "<|no_completion|> extra",
            });
      let entered!: () => void;
      const started = new Promise<void>((done) => {
        entered = done;
      });
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(first)
          .mockImplementationOnce(async () => {
            entered();
            return second;
          }),
      );
      const events: any[] = [];
      const session = createExtensionSession(h.api, h.context, {
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        await started;
        await new Promise<void>((done) => setImmediate(done));
        expect(events).toContainEqual(
          expect.objectContaining({ scopeKind: "speculative", stage: "validation", reason }),
        );
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(["invalid", "throw", "abort"] as const)(
    "reports a controlled speculative %s outcome correctly",
    async (outcome) => {
      const h = setup();
      h.document.text = "a\nnext";
      const cursor = { line: 0, character: 1 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      let entered!: (signal: AbortSignal) => void, reject!: (error: Error) => void;
      const started = new Promise<AbortSignal>((done) => {
        entered = done;
      });
      const request = vi
        .fn()
        .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
        .mockImplementationOnce(async (_snapshot, signal) => {
          entered(signal);
          if (outcome === "invalid") return { start: -1, end: 0, text: "x" };
          if (outcome === "throw") throw new Error("failure");
          return new Promise((_resolve, fail) => {
            reject = fail;
          });
        });
      const events: any[] = [];
      const session = createExtensionSession(h.api, h.context, {
        request,
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        const signal = await started;
        if (outcome === "abort") {
          h.configuration.fire({ affectsConfiguration: () => true });
          expect(signal.aborted).toBe(true);
          reject(new Error("cancelled"));
        }
        await new Promise<void>((done) => setImmediate(done));
        const spec = events.filter((event) => event.scopeKind === "speculative");
        if (outcome === "abort")
          expect(spec).toContainEqual(
            expect.objectContaining({ stage: "invalidation", reason: "cancelled" }),
          );
        else
          expect(spec).toContainEqual(
            expect.objectContaining({
              stage: "validation",
              reason: outcome === "invalid" ? "invalid-response" : "transport-error",
            }),
          );
      } finally {
        session.dispose();
      }
    },
  );

  it("reports a suppressed speculative continuation without claiming cancellation", async () => {
    const h = setup();
    h.settings.intelliSenseShortlist = false;
    h.document.text = "a\n  ";
    const cursor = { line: 0, character: 1 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: JSON.stringify({
                edits: [{ kind: "edit", anchor: "a", occurrence: 0, replacement: "a!" }],
              }),
            },
          ],
        },
      ],
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
    let entered!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    let suppressSpeculation = false;
    const requestCompletionResult = completion.requestCompletionResult;
    const complete = vi
      .spyOn(completion, "requestCompletionResult")
      .mockImplementation(async (...args) => {
        if (suppressSpeculation) {
          entered();
          return { status: "suppressed" };
        }
        return requestCompletionResult(...args);
      });
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      suppressSpeculation = true;
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
      await started;
      await new Promise<void>((done) => setImmediate(done));
      expect(events).toContainEqual(
        expect.objectContaining({
          scopeKind: "speculative",
          stage: "validation",
          reason: "suppressed",
        }),
      );
      expect(
        events.some((event) => event.scopeKind === "speculative" && event.stage === "invalidation"),
      ).toBe(false);
    } finally {
      session.dispose();
      complete.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("does not start queued work after eligibility observation reentrantly invalidates it", async () => {
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const events: any[] = [];
    let changed = false;
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
        if (event.stage === "eligibility" && !changed) {
          changed = true;
          h.selection.fire({ textEditor: h.editor });
        }
      },
    });
    try {
      await session.trigger("manual");
      expect(changed).toBe(true);
      expect(request).not.toHaveBeenCalled();
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({
          stage: "invalidation",
          requestId: events.find((event) => event.stage === "eligibility").requestId,
        }),
      );
    } finally {
      session.dispose();
    }
  });

  it("supersedes an eligibility observer's queued request when the snapshot changes", async () => {
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const events: any[] = [];
    let nested: Promise<void> | undefined;
    let changed = false;
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
        if (event.stage === "eligibility" && !changed) {
          changed = true;
          const moved = { line: 0, character: 4 };
          h.editor.selection = { active: moved, start: moved, end: moved };
          nested = session.trigger("manual");
        }
      },
    });
    try {
      await session.trigger("manual");
      expect(nested).toBeDefined();
      await nested;
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0][0].cursor).toBe(4);
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({
          stage: "invalidation",
          cause: "request-superseded",
          requestId: events.find((event) => event.stage === "eligibility").requestId,
        }),
      );
    } finally {
      session.dispose();
    }
  });

  it("cancels a queued request when a reentrant request becomes ineligible", async () => {
    const h = setup();
    const request = vi.fn().mockResolvedValue(undefined);
    const events: SessionObservation[] = [];
    let nested: Promise<void> | undefined;
    let changed = false;
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
        if (event.stage === "eligibility" && !changed) {
          changed = true;
          h.api.window.state = { focused: false, active: false };
          nested = session.trigger("manual");
        }
      },
    });
    try {
      await session.trigger("manual");
      expect(nested).toBeDefined();
      await nested;
      expect(request).not.toHaveBeenCalled();
      const entries = h.contentProvider
        .provideTextDocumentContent()
        .split("\n")
        .map((line: string) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({
          stage: "invalidation",
          reason: "cancelled",
          cause: "request-ineligible",
          requestId: events.find((event) => event.stage === "eligibility")!.requestId,
        }),
      );
    } finally {
      session.dispose();
    }
  });

  it("invalidates a preview immediately without a speculative lookup when no prediction exists", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    try {
      await session.trigger("manual");
      const collect = vi.spyOn(contextModule, "collectContext");
      vi.mocked(h.api.commands.executeCommand).mockClear();
      const moved = { line: 0, character: 4 };
      h.editor.selection = { active: moved, start: moved, end: moved };
      const pending = h.selection.fire({ textEditor: h.editor });
      expect(h.api.commands.executeCommand).toHaveBeenCalledWith(
        "editor.action.inlineSuggest.hide",
      );
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      await Promise.all(h.selection.fire({ textEditor: h.editor }));
      await Promise.all(pending);
      expect(collect).not.toHaveBeenCalled();
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a😀bc");
    } finally {
      session.dispose();
      vi.restoreAllMocks();
    }
  });

  it("does not claim speculative reuse when publication is invalidated reentrantly", async () => {
    const h = setup();
    h.document.text = "a\nnext";
    const cursor = { line: 0, character: 1 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    let entered!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
      .mockImplementationOnce(async () => {
        entered();
        return { start: 3, end: 7, text: "later" };
      });
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await started;
      await new Promise<void>((done) => setImmediate(done));
      let invalidated = false;
      vi.mocked(h.api.commands.executeCommand).mockImplementation((command, ...args) => {
        if (command === "setContext" && args[1] === true && !invalidated) {
          invalidated = true;
          const moved = { line: 1, character: 1 };
          h.editor.selection = { active: moved, start: moved, end: moved };
          h.selection.fire({ textEditor: h.editor });
        }
        return Promise.resolve(undefined);
      });
      const target = { line: 1, character: 0 };
      h.editor.selection = { active: target, start: target, end: target };
      await Promise.all(h.selection.fire({ textEditor: h.editor }));
      expect(invalidated).toBe(true);
      const lookup = events.findLast(
        (event) => event.scopeKind === "automatic" && event.stage === "anticipation",
      );
      expect(lookup).toMatchObject({ reason: "suppressed" });
      expect(lookup).not.toHaveProperty("relatedRequestId");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a!\nnext");
    } finally {
      session.dispose();
    }
  });

  it.each([
    ["immediate", ["a"], "+b;", "after-selection"],
    ["deferred", ["a", "+"], "b;", "after-selection"],
    ["immediate", ["a+b;"], "", "after-selection"],
    ["deferred", ["a"], "+b;", "before-caret"],
    ["deferred", ["a+b;"], "", "before-caret"],
    ["deferred", ["a"], "+b;", "before-selection"],
    ["deferred", ["a+b;"], "", "before-selection"],
    ["immediate", ["a"], "+b;", "before-selection"],
    ["immediate", ["a+b;"], "", "before-selection"],
  ] as const)(
    "reconciles an in-flight completion after %s caret updates and typing %j (%s, %s)",
    async (ordering, typed, remainder, resolution) => {
      vi.useFakeTimers();
      const { h, offset, initial, started, fetch, finish, session } = delayedCompletionFixture();
      try {
        const work = session.trigger("manual");
        await started;
        const resolveResponse = async () => {
          finish();
          await vi.advanceTimersByTimeAsync(0);
        };
        let cursor = offset;
        for (const text of typed) {
          h.document.text += text;
          h.document.version++;
          const moved = { line: 0, character: cursor + text.length };
          if (ordering === "immediate")
            h.editor.selection = { active: moved, start: moved, end: moved };
          h.changes.fire({
            document: h.document,
            contentChanges: [{ rangeOffset: cursor, rangeLength: 0, text }],
          });
          if (resolution === "before-caret") await resolveResponse();
          h.editor.selection = { active: moved, start: moved, end: moved };
          if (resolution === "before-selection") await resolveResponse();
          if (resolution === "before-selection" && ordering === "immediate") await work;
          h.selection.fire({ textEditor: h.editor });
          cursor += text.length;
        }
        if (resolution === "after-selection") await resolveResponse();
        await work;
        const items = h.inlineProvider.provideInlineCompletionItems(
          h.document,
          h.editor.selection.active,
          {},
          { isCancellationRequested: false },
        );
        expect(items.map((item: { insertText: string }) => item.insertText)).toEqual(
          remainder ? [remainder] : [],
        );
        const lines = h.appendOutputLine.mock.calls.map(([line]) => line);
        expect(lines.some((line) => line.includes("stage=reuse reason=reused"))).toBe(!!remainder);
        if (remainder) {
          vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
            { range: { start: initial, end: initial }, severity: 0 },
          ] as VSCode.Diagnostic[]);
          h.diagnosticsChanged.fire({ uris: [h.document.uri] });
          expect(
            h.inlineProvider.provideInlineCompletionItems(
              h.document,
              h.editor.selection.active,
              {},
              { isCancellationRequested: false },
            )[0]?.insertText,
          ).toBe(remainder);
        }
        await vi.advanceTimersByTimeAsync(1000);
        expect(fetch).toHaveBeenCalledOnce();
        if (remainder) await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("const value = a+b;");
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it.each(["pending", "displayed"] as const)(
    "handles Backspace with a %s FIM completion",
    async (state) => {
      vi.useFakeTimers();
      const prefix = "process.stdout";
      const { h, offset, started, fetch, finish, session } = delayedCompletionFixture(prefix, true);
      const items = () =>
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          h.editor.selection.active,
          {},
          { isCancellationRequested: false },
        );
      try {
        const work = session.trigger("manual");
        await started;
        if (state === "displayed") {
          finish(".write(message);");
          await work;
          expect(items()[0]?.insertText).toBe(".write(message);");
        }

        const shortened = prefix.slice(0, -1);
        h.document.text = shortened;
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset - 1, rangeLength: 1, text: "" }],
        });
        const position = h.document.positionAt(shortened.length);
        h.editor.selection = { active: position, start: position, end: position };
        h.selection.fire({ textEditor: h.editor });
        if (state === "pending") {
          expect(fetch.mock.calls[0]![1].signal.aborted).toBe(false);
          finish(".write(message);");
          await work;
          expect(items()[0]?.insertText).toBe("t.write(message);");
          await vi.advanceTimersByTimeAsync(1000);
          expect(fetch).toHaveBeenCalledOnce();
          await h.commands.get("openaiNextEdit.acceptSuggestion")!();
          expect(h.document.text).toBe("process.stdout.write(message);");
        } else {
          expect(items()).toEqual([]);
          await vi.advanceTimersByTimeAsync(1000);
          expect(fetch).toHaveBeenCalledTimes(2);
          const request = JSON.parse(String(fetch.mock.calls[1]![1].body));
          expect(JSON.parse(request.input)).toMatchObject({ before: shortened, after: "" });
          expect(items()[0]?.insertText).toBe("fresh;");
        }
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it("reuses an in-flight completion after typing an opening parenthesis", async () => {
    vi.useFakeTimers();
    const prefix = "process.stdout.write";
    const { h, offset, started, fetch, finish, session } = delayedCompletionFixture(prefix, true);
    try {
      const work = session.trigger("manual");
      await started;
      h.document.text += "(";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "(" }],
      });
      const position = h.document.positionAt(offset + 1);
      h.editor.selection = { active: position, start: position, end: position };
      h.selection.fire({ textEditor: h.editor });
      finish("(message);");
      await work;
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      );
      expect(items.map((item: { insertText: string }) => item.insertText)).toEqual(["message);"]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledOnce();
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("process.stdout.write(message);");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each(
    (
      [
        "immediate",
        "deferred",
        "response-before-selection",
        "silent-before-response",
        "silent-after-response",
      ] as const
    ).flatMap((ordering) => [
      {
        ordering,
        pairName: "parentheses",
        beforePair: "console.log",
        opening: "(",
        closing: ")",
        oldInsertion: "(old);",
      },
      {
        ordering,
        pairName: "brackets",
        beforePair: "const values = ",
        opening: "[",
        closing: "]",
        oldInsertion: "[];",
      },
    ]),
  )(
    "requests a fresh snapshot inside $pairName with $ordering caret update",
    async ({ ordering, beforePair, opening, closing, oldInsertion }) => {
      vi.useFakeTimers();
      const { h, offset, started, fetch, response, finish, session } = delayedCompletionFixture(
        beforePair,
        true,
      );
      const before = beforePair + opening;
      const pair = opening + closing;
      const silent = ordering === "silent-before-response" || ordering === "silent-after-response";
      const replyFirst =
        ordering === "response-before-selection" || ordering === "silent-after-response";
      try {
        const work = session.trigger("manual");
        await started;
        fetch.mockResolvedValueOnce(response(before + "message" + closing));
        h.document.text += pair;
        h.document.version++;
        const position = h.document.positionAt(offset + 1);
        if (ordering === "immediate")
          h.editor.selection = { active: position, start: position, end: position };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: pair }],
        });
        if (replyFirst) {
          finish(oldInsertion);
          await vi.advanceTimersByTimeAsync(0);
        }
        h.editor.selection = { active: position, start: position, end: position };
        if (!silent) h.selection.fire({ textEditor: h.editor });
        if (ordering === "response-before-selection") {
          expect(
            h.inlineProvider.provideInlineCompletionItems(
              h.document,
              position,
              {},
              { isCancellationRequested: false },
            ),
          ).toEqual([]);
        } else if (!silent) {
          expect(fetch.mock.calls[0]![1].signal.aborted).toBe(true);
        }
        if (!replyFirst) finish(oldInsertion);
        if (silent) await vi.advanceTimersByTimeAsync(2000);
        await work;
        await vi.advanceTimersByTimeAsync(1000);
        expect(fetch).toHaveBeenCalledTimes(2);
        const request = JSON.parse(String(fetch.mock.calls[1]![1].body));
        const input = JSON.parse(request.input);
        expect(input).toMatchObject({ before, after: closing });
        const items = h.inlineProvider.provideInlineCompletionItems(
          h.document,
          position,
          {},
          { isCancellationRequested: false },
        );
        expect(items.map((item: { insertText: string }) => item.insertText)).toEqual(["message"]);
        if (silent)
          expect(
            vi
              .mocked(h.api.commands.executeCommand)
              .mock.calls.filter(([id]) => id === "editor.action.inlineSuggest.trigger"),
          ).toHaveLength(1);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe(before + "message" + closing);
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it.each([false, true])(
    "handles an insertion after an automatic request with no caret notification (dismissed: %s)",
    async (dismissed) => {
      vi.useFakeTimers();
      const prefix = "const values =";
      const { h, offset, started, fetch, response, finishRaw, session } =
        delayedCompletionFixture(prefix);
      try {
        h.document.text += " ";
        h.document.version++;
        const afterSpace = h.document.positionAt(offset + 1);
        h.editor.selection = { active: afterSpace, start: afterSpace, end: afterSpace };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: " " }],
        });
        await vi.advanceTimersByTimeAsync(300);
        await bounded(started);
        expect(fetch).toHaveBeenCalledOnce();
        const [, init] = fetch.mock.calls[0]!;
        const first = JSON.parse(String(init.body));
        expect(first.model).toBe(providerModule.modelForRoute("continuation"));
        expect(JSON.parse(first.input)).toMatchObject({ before: prefix + " ", after: "" });
        fetch.mockResolvedValueOnce(response(prefix + " [message]"));

        h.document.text += "[]";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset + 1, rangeLength: 0, text: "[]" }],
        });
        expect(init.signal.aborted).toBe(false);
        if (dismissed) await h.commands.get("openaiNextEdit.dismissSuggestion")!();
        const inside = h.document.positionAt(offset + 2);
        h.editor.selection = { active: inside, start: inside, end: inside };
        h.selection.fire({
          textEditor: h.editor,
          kind: h.api.TextEditorSelectionChangeKind.Keyboard,
        });
        expect(init.signal.aborted).toBe(true);
        finishRaw(prefix + " [];");
        await vi.advanceTimersByTimeAsync(1000);
        if (dismissed) {
          expect(fetch).toHaveBeenCalledOnce();
          expect(h.inlineProvider.provideInlineCompletionItems(h.document, inside, {}, {})).toEqual(
            [],
          );
          expect(h.document.text).toBe(prefix + " []");
          return;
        }
        expect(fetch).toHaveBeenCalledTimes(2);
        const second = JSON.parse(String(fetch.mock.calls[1]![1].body));
        expect(second.model).toBe(providerModule.modelForRoute("continuation"));
        expect(JSON.parse(second.input)).toMatchObject({ before: prefix + " [", after: "]" });
        const [item] = h.inlineProvider.provideInlineCompletionItems(h.document, inside, {}, {});
        expect(item.insertText).toBe("message");
        expect(item.range).toEqual({ start: inside, end: inside });
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        expect(h.document.text).toBe(prefix + " [message]");
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "already placed without a notification",
    "already placed with a duplicate notification",
    "moved silently after the document change",
  ] as const)("uses an interior caret once when it is %s", async (ordering) => {
    vi.useFakeTimers();
    const h = setup();
    const prefix = "const values = ";
    const pair = "[ ]";
    const offset = prefix.length;
    h.document.text = prefix;
    const initial = h.document.positionAt(offset);
    h.editor.selection = { active: initial, start: initial, end: initial };
    const response = (text: string) =>
      Response.json({
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text }],
          },
        ],
      });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response("<|no_completion|>"))
      .mockResolvedValueOnce(response('{"edits":[]}'));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      h.document.text += pair;
      h.document.version++;
      const inside = h.document.positionAt(offset + 1);
      const placement = { active: inside, start: inside, end: inside };
      const movedSilently = ordering === "moved silently after the document change";
      if (!movedSilently) h.editor.selection = placement;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: pair }],
      });
      if (movedSilently) {
        await vi.advanceTimersByTimeAsync(150);
        expect(fetch).not.toHaveBeenCalled();
        h.editor.selection = placement;
      }
      if (ordering === "already placed with a duplicate notification") {
        h.selection.fire({
          textEditor: h.editor,
          kind: h.api.TextEditorSelectionChangeKind.Keyboard,
        });
      }
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledOnce();
      const first = JSON.parse(String(fetch.mock.calls[0]![1].body));
      expect(first.model).toBe(providerModule.modelForRoute("continuation"));
      expect(JSON.parse(first.input)).toMatchObject({ before: prefix + "[", after: " ]" });

      const navigated = h.document.positionAt(offset + 2);
      h.editor.selection = { active: navigated, start: navigated, end: navigated };
      h.selection.fire({
        textEditor: h.editor,
        kind: h.api.TextEditorSelectionChangeKind.Keyboard,
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledOnce();
      await session.trigger("manual");
      expect(fetch).toHaveBeenCalledTimes(2);
      const second = JSON.parse(String(fetch.mock.calls[1]![1].body));
      expect(second.model).toBe(providerModule.modelForRoute("next-edit"));
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("cancels an active interior completion when Left moves back to the insertion start", async () => {
    vi.useFakeTimers();
    const prefix = "const values = ";
    const { h, offset, initial, started, fetch, finishRaw, session } =
      delayedCompletionFixture(prefix);
    try {
      h.document.text += "[]";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "[]" }],
      });
      const inside = h.document.positionAt(offset + 1);
      h.editor.selection = { active: inside, start: inside, end: inside };
      await vi.advanceTimersByTimeAsync(300);
      await bounded(started);
      expect(fetch).toHaveBeenCalledOnce();
      const [, init] = fetch.mock.calls[0]!;
      const first = JSON.parse(String(init.body));
      expect(JSON.parse(first.input)).toMatchObject({ before: prefix + "[", after: "]" });

      h.editor.selection = { active: initial, start: initial, end: initial };
      h.selection.fire({
        textEditor: h.editor,
        kind: h.api.TextEditorSelectionChangeKind.Keyboard,
      });
      expect(init.signal.aborted).toBe(true);
      finishRaw(prefix + "[message]");
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledOnce();
      expect(h.inlineProvider.provideInlineCompletionItems(h.document, initial, {}, {})).toEqual(
        [],
      );
      expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
      expect(h.document.text).toBe(prefix + "[]");
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["inside", "at the end of"] as const)(
    "cancels pending automatic work after the editor already placed the caret %s a paste",
    async (placement) => {
      vi.useFakeTimers();
      const h = setup();
      const prefix = "const values = ";
      const paste = "[ ]";
      const offset = prefix.length;
      h.document.text = prefix;
      const initial = h.document.positionAt(offset);
      h.editor.selection = { active: initial, start: initial, end: initial };
      const session = createExtensionSession(h.api, h.context);
      try {
        h.document.text += paste;
        h.document.version++;
        const placedOffset = offset + paste.length - (placement === "inside" ? 1 : 0);
        const placed = h.document.positionAt(placedOffset);
        h.editor.selection = { active: placed, start: placed, end: placed };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: paste }],
        });
        await vi.advanceTimersByTimeAsync(150);
        expect(unexpectedFetch).not.toHaveBeenCalled();

        const moved = h.document.positionAt(placedOffset - 1);
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({
          textEditor: h.editor,
          kind: h.api.TextEditorSelectionChangeKind.Keyboard,
        });
        await vi.advanceTimersByTimeAsync(1000);
        expect(unexpectedFetch).not.toHaveBeenCalled();
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
        expect(h.document.text).toBe(prefix + paste);
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["console.log", "()"],
    ["const values = ", "[]"],
  ] as const)("reuses a matching in-flight completion at the end of %s%s", async (prefix, pair) => {
    vi.useFakeTimers();
    const { h, offset, started, fetch, finish, session } = delayedCompletionFixture(prefix, true);
    try {
      const work = session.trigger("manual");
      await started;
      h.document.text += pair;
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: pair }],
      });
      const position = h.document.positionAt(offset + 2);
      h.editor.selection = { active: position, start: position, end: position };
      h.selection.fire({ textEditor: h.editor });
      finish(pair + ";");
      await work;
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      );
      expect(items.map((item: { insertText: string }) => item.insertText)).toEqual([";"]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("requests the current snapshot when typing diverges after a pending Backspace", async () => {
    vi.useFakeTimers();
    const prefix = "process.stdout";
    const { h, offset, started, fetch, finish, session } = delayedCompletionFixture(prefix, true);
    try {
      const work = session.trigger("manual");
      await started;
      h.document.text = prefix.slice(0, -1);
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset - 1, rangeLength: 1, text: "" }],
      });
      let position = h.document.positionAt(offset - 1);
      h.editor.selection = { active: position, start: position, end: position };
      h.selection.fire({ textEditor: h.editor });
      h.document.text += "x";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: offset - 1, rangeLength: 0, text: "x" }],
      });
      position = h.document.positionAt(offset);
      h.editor.selection = { active: position, start: position, end: position };
      h.selection.fire({ textEditor: h.editor });
      finish(".write(message);");
      await work;
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledTimes(2);
      const request = JSON.parse(String(fetch.mock.calls[1]![1].body));
      expect(JSON.parse(request.input)).toMatchObject({ before: "process.stdoux", after: "" });
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        position,
        {},
        { isCancellationRequested: false },
      );
      expect(items.map((item: { insertText: string }) => item.insertText)).toEqual(["fresh;"]);
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("reuses a member completion after typing and correcting a character", async () => {
    vi.useFakeTimers();
    const { h, offset, started, fetch, finish, session } = delayedCompletionFixture(
      "process.stdout",
      true,
    );
    try {
      const work = session.trigger("manual");
      await started;
      for (const [text, rangeOffset, rangeLength] of [
        [".", offset, 0],
        ["x", offset + 1, 0],
        ["", offset + 1, 1],
      ] as const) {
        h.document.text =
          h.document.text.slice(0, rangeOffset) +
          text +
          h.document.text.slice(rangeOffset + rangeLength);
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset, rangeLength, text }],
        });
        const position = h.document.positionAt(rangeOffset + text.length);
        h.editor.selection = { active: position, start: position, end: position };
        h.selection.fire({ textEditor: h.editor });
      }
      finish(".write(message);");
      await work;
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        h.editor.selection.active,
        {},
        { isCancellationRequested: false },
      );
      expect(items.map((item: { insertText: string }) => item.insertText)).toEqual([
        "write(message);",
      ]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each(["selection", "configuration"] as const)(
    "discards an in-flight completion after typing and %s invalidation",
    async (cause) => {
      vi.useFakeTimers();
      const { h, offset, initial, started, finish, session } = delayedCompletionFixture();
      const moved = { line: 0, character: offset + 1 };
      try {
        const work = session.trigger("manual");
        await started;
        h.document.text += "a";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        if (cause === "selection") {
          h.editor.selection = { active: initial, start: initial, end: initial };
          h.selection.fire({ textEditor: h.editor });
        } else {
          h.settings.enabled = false;
          h.configuration.fire({ affectsConfiguration: () => true });
        }
        finish();
        await work;
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            h.editor.selection.active,
            {},
            { isCancellationRequested: false },
          ),
        ).toEqual([]);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("const value = a");
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["const value = a+b;", false],
    ["const value = a+b;", true],
    ["<|no_completion|>", false],
  ])(
    "requests the current document after typing and an in-flight response of %s (delayed selection: %s)",
    async (firstResponse, delayedSelection) => {
      vi.useFakeTimers();
      const { h, offset, started, fetch, finishRaw, session } = delayedCompletionFixture();
      const moved = { line: 0, character: offset + 1 };
      try {
        const work = session.trigger("manual");
        await started;
        h.document.text += "z";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "z" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        if (!delayedSelection) h.selection.fire({ textEditor: h.editor });
        finishRaw(firstResponse);
        if (delayedSelection) {
          await vi.advanceTimersByTimeAsync(0);
          h.selection.fire({ textEditor: h.editor });
        }
        await work;
        await vi.advanceTimersByTimeAsync(1000);
        expect(fetch).toHaveBeenCalledTimes(2);
        const request = JSON.parse(String(fetch.mock.calls[1]![1].body));
        expect(JSON.parse(request.input)).toMatchObject({ before: "const value = z", after: "" });
        const items = h.inlineProvider.provideInlineCompletionItems(
          h.document,
          moved,
          {},
          { isCancellationRequested: false },
        );
        expect(items.map((item: { insertText: string }) => item.insertText)).toEqual(["fresh;"]);
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it.each(["immediate", "deferred"] as const)(
    "preserves a real completion remainder through diagnostic changes after %s typing",
    async (ordering) => {
      vi.useFakeTimers();
      const h = setup();
      h.document.text = "const value = ";
      const offset = h.document.text.length;
      const initial = { line: 0, character: offset },
        moved = { line: 0, character: offset + 1 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } };
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        { range, severity: 0 },
      ] as VSCode.Diagnostic[]);
      const fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "const value = a+b;" }],
              },
            ],
          }),
        ),
      );
      vi.stubGlobal("fetch", fetch);
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger("manual");
        h.document.text += "a";
        h.document.version++;
        if (ordering === "immediate")
          h.editor.selection = { active: moved, start: moved, end: moved };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        const provide = () =>
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            moved,
            {},
            { isCancellationRequested: false },
          );
        await vi.waitFor(() => expect(provide()).toHaveLength(1));
        const before = provide();
        expect(before).toHaveLength(1);
        expect(before[0].insertText).toBe("+b;");
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          { range, severity: 1 },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        expect(provide()[0]).toEqual(before[0]);
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        expect(provide()[0]).toEqual(before[0]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(fetch).toHaveBeenCalledOnce();
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("const value = a+b;");
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it.each(["selection", "configuration", "native rejection"] as const)(
    "does not preserve a real completion remainder after %s invalidation",
    async (change) => {
      vi.useFakeTimers();
      const h = setup();
      h.document.text = "const value = ";
      const offset = h.document.text.length;
      const initial = { line: 0, character: offset },
        moved = { line: 0, character: offset + 1 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "const value = a+b;" }],
              },
            ],
          }),
        ),
      );
      vi.stubGlobal("fetch", fetch);
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger("manual");
        h.document.text += "a";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        const provide = () =>
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            h.editor.selection.active,
            {},
            { isCancellationRequested: false },
          );
        await vi.waitFor(() => expect(provide()).toHaveLength(1));
        const [item] = provide();
        expect(item.insertText).toBe("+b;");
        if (change === "selection") {
          h.editor.selection = { active: initial, start: initial, end: initial };
          h.selection.fire({ textEditor: h.editor });
        } else if (change === "configuration") {
          h.settings.enabled = false;
          h.configuration.fire({ affectsConfiguration: () => true });
        } else h.inlineProvider.handleEndOfLifetime(item, { kind: 1 });
        const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          { range, severity: 0 },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        expect(provide()).toEqual([]);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("const value = a");
        await vi.advanceTimersByTimeAsync(300);
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it.each(["typing", "diagnostics"] as const)(
    "cancels a pending next-edit request on %s",
    async (cause) => {
      vi.useFakeTimers();
      const h = setup();
      h.document.text = "old";
      const cursor = { line: 0, character: 0 },
        moved = { line: 0, character: 1 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const events: SessionObservation[] = [];
      let finish!: (response: Response) => void;
      let entered!: (signal: AbortSignal) => void;
      const started = new Promise<AbortSignal>((resolve) => {
        entered = resolve;
      });
      const fetch = vi.fn((_url: unknown, options: { signal: AbortSignal }) => {
        entered(options.signal);
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      });
      vi.stubGlobal("fetch", fetch);
      const session = createExtensionSession(h.api, h.context, {
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        h.document.text = "";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 0, rangeLength: 3, text: "" }],
        });
        const work = session.trigger("manual");
        const signal = await started;
        expect(events).toContainEqual(
          expect.objectContaining({ stage: "routing", route: "next-edit" }),
        );
        if (cause === "typing") {
          h.document.text = "a";
          h.document.version++;
          h.changes.fire({
            document: h.document,
            contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: "a" }],
          });
          h.editor.selection = { active: moved, start: moved, end: moved };
          h.selection.fire({ textEditor: h.editor });
        } else {
          vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
            { range: { start: cursor, end: cursor }, severity: 0 },
          ] as VSCode.Diagnostic[]);
          h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        }
        expect(signal.aborted).toBe(true);
        finish(
          new Response(
            JSON.stringify({
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [
                    {
                      type: "output_text",
                      text: JSON.stringify({
                        kind: "edit",
                        anchor: "",
                        occurrence: 0,
                        replacement: "a+b;",
                      }),
                    },
                  ],
                },
              ],
            }),
          ),
        );
        await work;
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            h.editor.selection.active,
            {},
            { isCancellationRequested: false },
          ),
        ).toEqual([]);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe(cause === "typing" ? "a" : "");
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it("does not preserve a real next-edit insertion after diagnostics change", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.document.text = "old";
    const cursor = { line: 0, character: 0 },
      moved = { line: 0, character: 1 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const output = JSON.stringify({
      edits: [
        {
          kind: "edit",
          anchor: "",
          occurrence: 0,
          replacement: "a+b;",
        },
      ],
    });
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: output }],
            },
          ],
        }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    try {
      h.document.text = "";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 3, text: "" }],
      });
      await session.trigger("manual");
      expect(fetch).toHaveBeenCalledOnce();
      expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toMatchObject({
        model: providerModule.modelForRoute("next-edit"),
      });
      h.document.text = "a";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: "a" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      const provide = () =>
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          moved,
          {},
          { isCancellationRequested: false },
        );
      expect(provide()[0].insertText).toBe("+b;");
      const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        { range, severity: 0 },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      expect(provide()).toEqual([]);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a");
      await vi.advanceTimersByTimeAsync(300);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each(["before", "during"] as const)(
    "does not preserve a real completion remainder when closed context changes %s validation",
    async (timing) => {
      vi.useFakeTimers();
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
      f.h.document.text = 'import { b } from "./b";\nconst value = ';
      const offset = f.h.document.text.length;
      const initial = { line: 1, character: 14 },
        moved = { line: 1, character: 15 };
      f.h.editor.selection = { active: initial, start: initial, end: initial };
      const fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "const value = a+b;" }],
              },
            ],
          }),
        ),
      );
      vi.stubGlobal("fetch", fetch);
      const open = vi.spyOn(fs, "openSync");
      const actualStat = fs.statSync;
      let armed = false,
        changed = false,
        checks = 0;
      const stat = vi.spyOn(fs, "statSync").mockImplementation(((
        path: fs.PathLike,
        options?: fs.StatOptions,
      ) => {
        const result = actualStat(path, options as never);
        if (armed && String(path) === realpathSync(f.related.fsPath)) {
          checks++;
          if (!changed) {
            changed = true;
            writeFileSync(f.related.fsPath, "export const b = 'disk-new';");
          }
        }
        return result;
      }) as typeof fs.statSync);
      syncBuiltinESMExports();
      const session = createExtensionSession(f.h.api, f.h.context);
      try {
        await session.trigger("manual");
        expect(fetch).toHaveBeenCalledOnce();
        expect(
          open.mock.calls.some(([path]) => String(path) === realpathSync(f.related.fsPath)),
        ).toBe(true);

        f.h.document.text += "a";
        f.h.document.version++;
        f.h.changes.fire({
          document: f.h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        f.h.editor.selection = { active: moved, start: moved, end: moved };
        f.h.selection.fire({ textEditor: f.h.editor });
        const provide = () =>
          f.h.inlineProvider.provideInlineCompletionItems(
            f.h.document,
            moved,
            {},
            { isCancellationRequested: false },
          );
        await vi.waitFor(() => expect(provide()).toHaveLength(1));
        expect(provide()[0].insertText).toBe("+b;");
        if (timing === "before") writeFileSync(f.related.fsPath, "export const b = 'disk-new';");
        else armed = true;
        const range = { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } };
        vi.mocked(f.h.api.languages.getDiagnostics).mockReturnValue([
          { range, severity: 0 },
        ] as VSCode.Diagnostic[]);
        f.h.diagnosticsChanged.fire({ uris: [f.h.document.uri] });
        expect(provide()).toEqual([]);
        if (timing === "during") {
          expect(changed).toBe(true);
          expect(checks).toBeGreaterThanOrEqual(2);
        }
        await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(f.h.document.text).toBe('import { b } from "./b";\nconst value = a');
        await vi.advanceTimersByTimeAsync(300);
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
        stat.mockRestore();
        open.mockRestore();
        syncBuiltinESMExports();
        f.cleanup();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it.each(["selection-first", "foreground-first"] as const)(
    "preserves a real speculative completion remainder after a diagnostic change with %s",
    async (order) => {
      const h = setup();
      h.settings.intelliSenseShortlist = false;
      h.document.text = "a\n  ";
      const cursor = { line: 0, character: 1 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const envelope = (text: string) =>
        new Response(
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
      let ready!: () => void;
      const started = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          envelope(
            JSON.stringify({
              edits: [{ kind: "edit", anchor: "a", occurrence: 0, replacement: "a!" }],
            }),
          ),
        )
        .mockImplementationOnce(async () => {
          ready();
          return envelope("a!\na+b;  ");
        });
      vi.stubGlobal("fetch", fetch);
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger("manual");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        await started;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const target = { line: 1, character: 0 },
          moved = { line: 1, character: 1 };
        h.editor.selection = { active: target, start: target, end: target };
        if (order === "selection-first") h.selection.fire({ textEditor: h.editor });
        await session.trigger("automatic");
        h.document.text = "a!\na  ";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "a" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        const provide = () =>
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            moved,
            {},
            { isCancellationRequested: false },
          );
        await vi.waitFor(() => expect(provide()).toHaveLength(1));
        const before = provide();
        expect(before[0].insertText).toBe("+b;");
        const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          { range, severity: 0 },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        expect(provide()[0]).toEqual(before[0]);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("a!\na+b;  ");
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
      }
    },
  );

  it("discards a speculative completion canceled synchronously by its response observer", async () => {
    const h = setup();
    h.settings.intelliSenseShortlist = false;
    h.document.text = "a\n  ";
    const cursor = { line: 0, character: 1 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const envelope = (text: string) =>
      new Response(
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
    let observed!: () => void;
    const canceled = new Promise<void>((resolve) => {
      observed = resolve;
    });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        envelope(
          JSON.stringify({
            edits: [{ kind: "edit", anchor: "a", occurrence: 0, replacement: "a!" }],
          }),
        ),
      )
      .mockResolvedValueOnce(envelope("a!\na+b;  "));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context, {
      observeDiagnostic: (event) => {
        if (event.scopeKind === "speculative" && event.stage === "response-usable") {
          h.commands.get("openaiNextEdit.dismissSuggestion")!();
          observed();
        }
      },
    });
    try {
      await session.trigger("manual");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await canceled;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const target = { line: 1, character: 0 };
      h.editor.selection = { active: target, start: target, end: target };
      expect(
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          target,
          {},
          { isCancellationRequested: false },
        ),
      ).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
    }
  });

  it.each(["injected", "published"] as const)(
    "does not preserve a %s suggestion remainder through changed diagnostics",
    async (source) => {
      vi.useFakeTimers();
      const h = setup();
      const initial = { line: 0, character: 3 },
        moved = { line: 0, character: 4 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "next" });
      const session = createExtensionSession(h.api, h.context, { request });
      try {
        if (source === "injected") await session.trigger("manual");
        else
          expect(session.publish(session.snapshot()!, { start: 3, end: 3, text: "next" })).toBe(
            true,
          );
        h.document.text = "a😀nbc";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "n" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        const provide = () =>
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            moved,
            {},
            { isCancellationRequested: false },
          );
        expect(provide()[0].insertText).toBe("ext");
        const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          { range, severity: 0 },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        expect(provide()).toEqual([]);
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("a😀nbc");
        await vi.advanceTimersByTimeAsync(300);
        expect(request).toHaveBeenCalledTimes(source === "injected" ? 1 : 0);
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("preserves deferred completion reuse across an empty document notification", async () => {
    vi.useFakeTimers();
    const h = setup();
    const initial = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: initial, start: initial, end: initial };
    const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "next" });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      h.document.text = "a😀nbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "n" }],
      });
      h.changes.fire({ document: h.document, contentChanges: [] });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        moved,
        {},
        { isCancellationRequested: false },
      );
      expect(items).toHaveLength(1);
      expect(items[0].insertText).toBe("ext");
      h.document.text = "a😀nebc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 4, rangeLength: 0, text: "e" }],
      });
      const next = { line: 0, character: 5 };
      h.editor.selection = { active: next, start: next, end: next };
      h.selection.fire({ textEditor: h.editor });
      const remainder = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        next,
        {},
        { isCancellationRequested: false },
      );
      expect(remainder).toHaveLength(1);
      expect(remainder[0].insertText).toBe("xt");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await vi.advanceTimersByTimeAsync(300);
      expect(h.document.text).toBe("a😀nextbc");
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("preserves native acknowledgment and queued successor across an empty document notification", async () => {
    vi.useFakeTimers();
    const h = setup();
    const cursor = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "x" });
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      const future = {
        ...session.snapshot()!,
        version: 2,
        text: "a😀xbc",
        cursor: 4,
        selection: { start: 4, end: 4 },
      };
      expect(session.enqueue(future, { start: 4, end: 4, text: "y" })).toBe(true);
      h.document.text = "a😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.changes.fire({ document: h.document, contentChanges: [] });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      expect(classify).not.toHaveBeenCalled();
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(classify).toHaveBeenCalledOnce();
      expect(classify.mock.results[0].value).toBe(true);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await vi.advanceTimersByTimeAsync(300);
      expect(h.document.text).toBe("a😀xybc");
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      classify.mockRestore();
      vi.useRealTimers();
    }
  });

  it("ignores an empty notification for an unrelated document while keeping the current suggestion", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "x" });
    const related = {
      uri: {
        scheme: "file",
        fsPath: `${process.cwd()}/src/history/index.ts`,
        toString: () => pathToFileURL(`${process.cwd()}/src/history/index.ts`).toString(),
      },
      version: 1,
      languageId: "typescript",
      positionAt: (offset: number) => ({ line: 0, character: Math.min(offset, 9) }),
      getText: () => "unchanged",
    };
    (h.api.workspace.textDocuments as unknown as object[]).push(related);
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      h.changes.fire({ document: related, contentChanges: [] });
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a😀xbc");
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
    }
  });

  it.each([
    [1, "undo"],
    [2, "redo"],
  ] as const)("invalidates a suggestion on an empty %s event", async (reason, _name) => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
    });
    try {
      await session.trigger("manual");
      h.changes.fire({ document: h.document, reason, contentChanges: [] });
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a😀bc");
    } finally {
      session.dispose();
    }
  });

  it.each(["version", "text"] as const)(
    "fails closed if an empty event changes document %s",
    async (changed) => {
      const h = setup();
      const cursor = { line: 0, character: 3 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const session = createExtensionSession(h.api, h.context, {
        request: async () => ({ start: 3, end: 3, text: "x" }),
      });
      try {
        await session.trigger("manual");
        if (changed === "version") h.document.version++;
        else h.document.text = "b😀bc";
        h.changes.fire({ document: h.document, contentChanges: [] });
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe(changed === "text" ? "b😀bc" : "a😀bc");
      } finally {
        session.dispose();
      }
    },
  );

  it("preserves a staged edit when an empty notification follows the first command acceptance", async () => {
    vi.useFakeTimers();
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const edit = h.editor.edit.bind(h.editor);
    h.editor.edit = async (builder) => {
      const result = edit(builder);
      h.changes.fire({ document: h.document, contentChanges: [] });
      return result;
    };
    const request = vi.fn().mockResolvedValue({ start: 0, end: 1, text: "A", postApplyCursor: 0 });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      const future = {
        ...session.snapshot()!,
        version: 2,
        text: "A😀bc",
        cursor: 0,
        selection: { start: 0, end: 0 },
      };
      expect(session.enqueue(future, { start: 4, end: 5, text: "C" })).toBe(true);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("A😀bc");
      h.selection.fire({ textEditor: h.editor });
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await vi.advanceTimersByTimeAsync(300);
      expect(h.document.text).toBe("A😀bC");
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    ["immediate", "remainder"],
    ["deferred", "remainder"],
    ["immediate", "consumed"],
    ["deferred", "consumed"],
  ] as const)("reports %s %s typing reuse on the originating scope", async (ordering, outcome) => {
    vi.useFakeTimers();
    const h = setup();
    const initial = { line: 0, character: 3 },
      inserted = outcome === "consumed" ? "next" : "n",
      moved = { line: 0, character: 3 + inserted.length };
    h.editor.selection = { active: initial, start: initial, end: initial };
    const request = vi.fn().mockResolvedValue({ start: 3, end: 3, text: "next" });
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      const id = events.find((event) => event.stage === "eligibility").requestId;
      h.document.text = `a😀${inserted}bc`;
      h.document.version++;
      if (ordering === "immediate")
        h.editor.selection = { active: moved, start: moved, end: moved };
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: inserted }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      const reuses = events.filter((event) => event.stage === "reuse" && event.requestId === id);
      expect(reuses).toEqual([
        expect.objectContaining({ reason: outcome === "consumed" ? "consumed" : "reused" }),
      ]);
      expect(reuses[0]).not.toHaveProperty("requestCount");

      const items = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        moved,
        {},
        { isCancellationRequested: false },
      );
      if (outcome === "consumed") expect(items).toEqual([]);
      else expect(items[0].insertText).toBe("ext");
      vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: 0,
        },
      ] as VSCode.Diagnostic[]);
      h.diagnosticsChanged.fire({ uris: [h.document.uri] });
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    ["manual", "continuation"],
    ["manual", "next-edit"],
    ["automatic", "continuation"],
    ["automatic", "next-edit"],
  ] as const)("reports the chosen %s route %s", async (kind, route) => {
    const h = setup();
    h.document.text = route === "continuation" ? "const value = " : "old value";
    const start = route === "continuation" ? h.document.text.length : 0,
      end = route === "continuation" ? start : 3;
    h.editor.selection = {
      start: { line: 0, character: start },
      end: { line: 0, character: end },
      active: { line: 0, character: end },
    };
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: async () => undefined,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger(kind);
      const eligibility = events.find((event) => event.stage === "eligibility");
      expect(events).toContainEqual(
        expect.objectContaining({
          stage: "routing",
          scopeKind: kind,
          requestId: eligibility.requestId,
          route,
        }),
      );
      expect(JSON.stringify(events)).not.toContain("old value");
    } finally {
      session.dispose();
    }
  });

  it.each([
    ["a\nnext", "next-edit"],
    ["a\n  ", "continuation"],
  ] as const)("reports the speculative route %s as %s", async (text, route) => {
    const h = setup();
    h.settings.intelliSenseShortlist = false;
    h.document.text = text;
    const cursor = { line: 0, character: 1 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    let entered!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
      .mockImplementationOnce(async () => {
        entered();
        return undefined;
      });
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await started;
      expect(events).toContainEqual(
        expect.objectContaining({ stage: "routing", scopeKind: "speculative", route }),
      );
    } finally {
      session.dispose();
    }
  });

  it("reports an editor-shown native item once per current presentation and ignores stale callbacks", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 3, end: 3, text: "x" })
      .mockResolvedValueOnce({ start: 3, end: 3, text: "y" });
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      const provide = () =>
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          cursor,
          {},
          { isCancellationRequested: false },
        );
      const [first] = provide();
      const [samePresentation] = provide();
      expect(events.some((event) => event.stage === "displayed")).toBe(false);
      h.inlineProvider.handleDidShowCompletionItem(first);
      h.inlineProvider.handleDidShowCompletionItem(samePresentation);
      const shown = events.filter((event) => event.stage === "displayed");
      expect(shown).toHaveLength(1);
      const handoff = events.find((event) => event.stage === "provider-handoff");
      expect(shown[0].requestId).toBe(handoff.requestId);
      h.commands.get("openaiNextEdit.dismissSuggestion")!();
      await session.trigger("manual");
      const [second] = provide();
      h.inlineProvider.handleDidShowCompletionItem(first);
      expect(events.filter((event) => event.stage === "displayed")).toHaveLength(1);
      h.inlineProvider.handleDidShowCompletionItem(second);
      expect(events.filter((event) => event.stage === "displayed")).toHaveLength(2);
      session.dispose();
      h.inlineProvider.handleDidShowCompletionItem(second);
      expect(events.filter((event) => event.stage === "displayed")).toHaveLength(2);
    } finally {
      session.dispose();
    }
  });

  it("persists only recent identities and reloads closed-file contents across session recreation", async () => {
    const f = recentFixture();
    vi.stubGlobal("fetch", f.fetch);
    let session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(f.relatedFrom(0)).toContainEqual(
        expect.objectContaining({ path: "b.ts", text: "export const b = 'unsaved';" }),
      );
      expect(JSON.stringify([...f.state])).not.toContain("unsaved");
      expect(JSON.stringify([...f.state])).toContain(f.related.toString());
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.h.closed.fire(f.openRelated);
      writeFileSync(f.related.fsPath, "export const b = 'disk-current';");
      await session.trigger("manual");
      expect(f.relatedFrom(1)).toContainEqual(
        expect.objectContaining({ path: "b.ts", text: "export const b = 'disk-current';" }),
      );
      session.dispose();
      session = createExtensionSession(f.h.api, f.h.context);
      await session.trigger("manual");
      expect(f.relatedFrom(2)).toContainEqual(
        expect.objectContaining({ path: "b.ts", text: "export const b = 'disk-current';" }),
      );
      expect(JSON.stringify([...f.state])).not.toContain("disk-current");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it.each(["missing", "oversized"] as const)(
    "skips and prunes %s closed files and non-file recent identities",
    async (condition) => {
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      if (condition === "missing") rmSync(f.related.fsPath);
      else writeFileSync(f.related.fsPath, fixtureAscii(1_000_001, "extension-large-closed-file"));
      f.state.set("openaiNextEdit.recentFiles", [
        f.related.toString(),
        "untitled:private",
        "https://example.test/private",
      ]);
      vi.stubGlobal("fetch", f.fetch);
      const session = createExtensionSession(f.h.api, f.h.context);
      try {
        await session.trigger("manual");
        expect(f.relatedFrom(0)).toEqual([]);
        const saved = JSON.stringify([...f.state]);
        expect(saved).not.toContain("untitled:private");
        expect(saved).not.toContain("https://example.test/private");
        expect(saved).not.toContain(f.related.toString());
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        f.cleanup();
      }
    },
  );

  it("purges newly excluded related identities so unexcluding cannot reload a closed file", async () => {
    const f = recentFixture();
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(f.relatedFrom(0)).toHaveLength(1);
      f.h.settings.exclusions = ["b.ts"];
      f.h.configuration.fire({ affectsConfiguration: () => true });
      await session.trigger("manual");
      expect(f.relatedFrom(1)).toEqual([]);
      expect(JSON.stringify([...f.state])).not.toContain(f.related.toString());
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.h.closed.fire(f.openRelated);
      f.h.settings.exclusions = [];
      f.h.configuration.fire({ affectsConfiguration: () => true });
      await session.trigger("manual");
      expect(f.relatedFrom(2)).toEqual([]);
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("aborts an in-flight request when a related file becomes excluded and discards its late response", async () => {
    const f = recentFixture();
    let entered!: (signal: AbortSignal) => void, resolve!: (response: Response) => void;
    const started = new Promise<AbortSignal>((done) => {
      entered = done;
    });
    const fetch = vi.fn((_url, init: RequestInit) => {
      entered(init.signal as AbortSignal);
      return new Promise<Response>((done) => {
        resolve = done;
      });
    });
    vi.stubGlobal("fetch", fetch);
    const events: any[] = [];
    const session = createExtensionSession(f.h.api, f.h.context, {
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      const work = session.trigger("manual");
      const signal = await started;
      expect(String(fetch.mock.calls[0][1].body)).toContain("unsaved");
      f.h.settings.exclusions = ["b.ts"];
      f.h.configuration.fire({ affectsConfiguration: () => true });
      expect(signal.aborted).toBe(true);
      resolve(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: '{"edits":[{"kind":"edit","anchor":"x","occurrence":0,"replacement":"z"}]}',
                  },
                ],
              },
            ],
          }),
        ),
      );
      await work;
      expect(events.some((event) => event.stage === "provider-handoff")).toBe(false);
      expect(f.h.document.text).toContain("const x = b");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("updates recent-file cache in event order while prior persistence remains pending", async () => {
    const f = recentFixture();
    let release!: () => void, filtered!: () => void;
    const firstWrite = new Promise<void>((done) => {
      release = done;
    });
    const filteredWrite = new Promise<void>((done) => {
      filtered = done;
    });
    const writes: unknown[] = [];
    f.h.context.workspaceState.update = vi.fn(async (key, value) => {
      writes.push(value);
      f.state.set(key, value);
      if (writes.length === 1) await firstWrite;
      else if (Array.isArray(value) && !value.includes(f.related.toString())) filtered();
    });
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      f.h.settings.exclusions = ["b.ts"];
      f.h.configuration.fire({ affectsConfiguration: () => true });
      await session.trigger("manual");
      expect(writes).toHaveLength(1);
      release();
      await filteredWrite;
      expect(writes.length).toBeGreaterThan(1);
      expect(JSON.stringify([...f.state])).not.toContain(f.related.toString());
    } finally {
      release();
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("uses the latest native memento cache across session recreation while an earlier write settles", async () => {
    const f = recentFixture();
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>((done) => {
      release = done;
    });
    const started = new Promise<void>((done) => {
      entered = done;
    });
    let held = false;
    f.h.context.workspaceState.update = vi.fn(async (key, value) => {
      f.state.set(key, value);
      if (!held && Array.isArray(value) && value.includes(f.related.toString())) {
        held = true;
        entered();
        await blocked;
      }
    });
    vi.stubGlobal("fetch", f.fetch);
    let session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      await started;
      session.dispose();
      f.h.settings.exclusions = ["b.ts"];
      session = createExtensionSession(f.h.api, f.h.context);
      await session.trigger("manual");
      await new Promise<void>((done) => setImmediate(done));
      release();
      await new Promise<void>((done) => setImmediate(done));
      expect(JSON.stringify([...f.state])).not.toContain(f.related.toString());
      expect(JSON.stringify([...f.state])).not.toContain("unsaved");
    } finally {
      release();
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("allows a tracked sensitive filename as active context", async () => {
    vi.mocked(gitContext.getGitContextState).mockRestore();
    const f = recentFixture();
    const sensitive = join(f.directory, ".env");
    writeFileSync(sensitive, "tracked configuration");
    fixtureGit(f.directory, "init", "-q");
    fixtureGit(f.directory, "add", ".env");
    const tree = fixtureGit(f.directory, "write-tree").trim();
    const commit = fixtureGit(f.directory, "commit-tree", tree, "-m", "fixture").trim();
    fixtureGit(f.directory, "update-ref", "HEAD", commit);
    f.h.document.uri = {
      scheme: "file",
      fsPath: sensitive,
      toString: () => pathToFileURL(sensitive).toString(),
    };
    f.h.document.text = "tracked configuration";
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(f.fetch).toHaveBeenCalledOnce();
      expect(String(f.fetch.mock.calls[0][1].body)).toContain("tracked configuration");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it.each(["selection", "inactive", "dispose"] as const)(
    "does not send or persist collected related files after %s during Git lookup",
    async (change) => {
      const f = recentFixture();
      let release!: () => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(gitContext.getGitContextState).mockImplementation(async () => {
        entered();
        await gate;
        return "existing";
      });
      const update = vi.spyOn(f.h.context.workspaceState, "update");
      vi.stubGlobal("fetch", f.fetch);
      const session = createExtensionSession(f.h.api, f.h.context);
      try {
        const work = session.trigger("manual");
        await started;
        if (change === "dispose") session.dispose();
        else if (change === "inactive") {
          f.h.api.window.activeTextEditor = undefined;
          f.h.active.fire(undefined);
        } else {
          const cursor = { line: 0, character: 0 };
          f.h.editor.selection = { active: cursor, start: cursor, end: cursor };
          f.h.selection.fire({ textEditor: f.h.editor });
        }
        update.mockClear();
        release();
        await work;
        expect(f.fetch).not.toHaveBeenCalled();
        expect(JSON.stringify(update.mock.calls)).not.toContain(f.related.toString());
      } finally {
        release();
        session.dispose();
        vi.unstubAllGlobals();
        f.cleanup();
      }
    },
  );

  it("routes a reversed selection to next-edit", async () => {
    const h = setup();
    h.editor.selection = {
      start: { line: 0, character: 1 },
      end: { line: 0, character: 3 },
      active: { line: 0, character: 1 },
    };
    const events: SessionObservation[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: async () => undefined,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      expect(events).toContainEqual(
        expect.objectContaining({ stage: "routing", route: "next-edit" }),
      );
    } finally {
      session.dispose();
    }
  });

  it("persists a switched editor in recent files without requesting inference", async () => {
    const f = recentFixture();
    let persisted!: () => void;
    const written = new Promise<void>((resolve) => {
      persisted = resolve;
    });
    const update = f.h.context.workspaceState.update;
    f.h.context.workspaceState.update = async (key, value) => {
      await update(key, value);
      if (Array.isArray(value) && value.includes(f.related.toString())) persisted();
    };
    const request = vi.fn();
    const session = createExtensionSession(f.h.api, f.h.context, { request });
    try {
      const editor = { ...f.h.editor, document: f.openRelated } as unknown as VSCode.TextEditor;
      f.h.api.window.activeTextEditor = editor;
      f.h.active.fire(editor);
      await written;
      expect(f.state.get("openaiNextEdit.recentFiles")).toContain(f.related.toString());
      expect(request).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      f.cleanup();
    }
  });

  it("does not send an ignored canonical file through a non-sensitive symlink", async () => {
    vi.mocked(gitContext.getGitContextState).mockRestore();
    const f = recentFixture();
    const target = join(f.directory, "private.ts"),
      alias = join(f.directory, "alias.ts");
    writeFileSync(join(f.directory, ".gitignore"), "private.ts\n");
    writeFileSync(target, "private content");
    symlinkSync(target, alias);
    fixtureGit(f.directory, "init", "-q");
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [pathToFileURL(alias).toString()]);
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(f.fetch).toHaveBeenCalledOnce();
      expect(JSON.stringify(f.relatedFrom(0))).not.toContain("private content");
      expect(JSON.stringify([...f.state])).not.toContain(pathToFileURL(alias).toString());
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("does not read a retargeted alias while its Git eligibility is pending", async () => {
    const f = recentFixture();
    const alias = join(f.directory, "alias.ts"),
      replacement = join(f.directory, "private.ts");
    writeFileSync(replacement, "private replacement");
    symlinkSync(f.related.fsPath, alias);
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [pathToFileURL(alias).toString()]);
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(gitContext.getGitContextState).mockImplementation(async (uri) => {
      if (uri === pathToFileURL(alias).toString()) {
        entered();
        await gate;
      }
      if (uri === pathToFileURL(realpathSync(replacement)).toString()) return "ignored";
      return "existing";
    });
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      const work = session.trigger("manual");
      await started;
      rmSync(alias);
      symlinkSync(replacement, alias);
      release();
      await work;
      if (f.fetch.mock.calls.length)
        expect(JSON.stringify(f.relatedFrom(0))).not.toContain("private replacement");
      expect(JSON.stringify([...f.state])).not.toContain(pathToFileURL(alias).toString());
    } finally {
      release();
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("checks exclusions and resolved workspace boundaries before opening closed recent files", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    const outside = mkdtempSync(join(tmpdir(), "next-edit-outside-"));
    const externalPath = join(outside, "outside.ts"),
      link = join(f.directory, "link.ts"),
      insideLink = join(f.directory, "inside-link.ts"),
      allowed = join(f.directory, "c.ts");
    writeFileSync(externalPath, "external-private");
    writeFileSync(allowed, "export const c = 1;");
    symlinkSync(externalPath, link);
    symlinkSync(f.related.fsPath, insideLink);
    f.state.set("openaiNextEdit.recentFiles", [
      pathToFileURL(allowed).toString(),
      f.related.toString(),
      pathToFileURL(link).toString(),
      pathToFileURL(insideLink).toString(),
    ]);
    f.h.settings.exclusions = ["b.ts"];
    vi.stubGlobal("fetch", f.fetch);
    const opened = vi.spyOn(fs, "openSync");
    syncBuiltinESMExports();
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      const paths = opened.mock.calls.map(([path]) => String(path));
      expect(paths).toContain(realpathSync(allowed));
      expect(paths).not.toContain(realpathSync(f.related.fsPath));
      expect(paths).not.toContain(realpathSync(externalPath));
      expect(f.relatedFrom(0)).toContainEqual(
        expect.objectContaining({ path: "c.ts", text: "export const c = 1;" }),
      );
      expect(JSON.stringify(f.relatedFrom(0))).not.toContain("disk-old");
      expect(JSON.stringify(f.relatedFrom(0))).not.toContain("external-private");
    } finally {
      session.dispose();
      opened.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllGlobals();
      f.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("skips an invalid UTF-8 closed file without leaking its bytes", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    writeFileSync(f.related.fsPath, Buffer.from([0xff, 0xfe, 0x61]));
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(f.relatedFrom(0)).toEqual([]);
      expect(JSON.stringify([...f.state])).not.toContain(f.related.toString());
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("keeps requests usable when recent-file persistence rejects", async () => {
    const f = recentFixture();
    const update = vi.fn(async (key: string, value: unknown) => {
      f.state.set(key, value);
      throw new Error("persistence unavailable");
    });
    f.h.context.workspaceState.update = update;
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      await session.trigger("manual");
      await Promise.resolve();
      expect(f.fetch).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenCalled();
      expect(f.relatedFrom(1)).toContainEqual(
        expect.objectContaining({ path: "b.ts", text: "export const b = 'unsaved';" }),
      );
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it.each(["closed", "reopened", "changed"] as const)(
    "does not read an open buffer %s while its Git check is pending",
    async (change) => {
      const f = recentFixture();
      const read = vi.spyOn(f.openRelated, "getText");
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(gitContext.getGitContextState).mockImplementation(async (uri) => {
        if (uri === f.related.toString()) {
          entered();
          await gate;
        }
        return "existing";
      });
      vi.stubGlobal("fetch", f.fetch);
      const session = createExtensionSession(f.h.api, f.h.context);
      read.mockClear();
      try {
        const work = session.trigger("manual");
        await started;
        if (change === "changed") f.openRelated.version++;
        else if (change === "reopened") {
          f.docs.splice(f.docs.indexOf(f.openRelated), 1, { ...f.openRelated });
        } else f.docs.splice(f.docs.indexOf(f.openRelated), 1);
        release();
        await work;
        expect(read).not.toHaveBeenCalled();
        expect(f.relatedFrom(0)).toEqual([]);
      } finally {
        release();
        session.dispose();
        vi.unstubAllGlobals();
        f.cleanup();
      }
    },
  );

  it("does not read an open alias retargeted after its Git check", async () => {
    const f = recentFixture();
    const alias = join(f.directory, "alias.ts");
    const replacement = join(f.directory, "replacement.ts");
    writeFileSync(replacement, "private replacement");
    symlinkSync(f.related.fsPath, alias);
    const aliasUri = pathToFileURL(alias).toString();
    f.openRelated.uri = { scheme: "file", fsPath: alias, toString: () => aliasUri };
    f.state.set("openaiNextEdit.recentFiles", [aliasUri]);
    const read = vi.spyOn(f.openRelated, "getText");
    const find = f.docs.find.bind(f.docs);
    vi.spyOn(f.docs, "find").mockImplementation((predicate, thisArg) => {
      const found = find(predicate, thisArg);
      if (found === f.openRelated) {
        rmSync(alias);
        symlinkSync(replacement, alias);
      }
      return found;
    });
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    read.mockClear();
    try {
      await session.trigger("manual");
      expect(read).not.toHaveBeenCalled();
      expect(f.fetch).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("reads a bounded unsaved related excerpt without splitting Unicode", async () => {
    const f = recentFixture();
    const excerpt = fixtureAscii(7999, "extension-unicode-related-excerpt");
    f.openRelated.text = `${excerpt}😀tail`;
    const read = vi.spyOn(f.openRelated, "getText");
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    read.mockClear();
    try {
      await session.trigger("manual");
      expect(f.relatedFrom(0)).toContainEqual(
        expect.objectContaining({ path: "b.ts", text: excerpt }),
      );
      expect(read).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({
          start: { line: 0, character: 0 },
          end: { line: 0, character: 8001 },
        }),
      );
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("bounds persisted recent identities and applies the related-file budget", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    const identities = Array.from({ length: 55 }, (_, index) => {
      const file = join(f.directory, `r${index}.ts`);
      writeFileSync(file, `export const marker${index} = ${index};`);
      return pathToFileURL(file).toString();
    });
    f.state.set("openaiNextEdit.recentFiles", identities);
    f.h.settings.relatedContext = 2;
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(f.relatedFrom(0).map((file) => file.path)).toEqual(["r0.ts", "r1.ts"]);
      const saved = f.state.get("openaiNextEdit.recentFiles") as string[];
      expect(saved.length).toBeLessThanOrEqual(50);
      expect(saved).toEqual(expect.arrayContaining(identities.slice(0, 2)));
      expect(JSON.stringify(saved)).not.toContain("marker0");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("does not read closed content on activation and stops after five successful related files", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    const files = Array.from({ length: 10 }, (_, index) => {
      const file = join(f.directory, `bound${index}.ts`);
      writeFileSync(file, `export const item${index} = ${index};`);
      return file;
    });
    f.state.set(
      "openaiNextEdit.recentFiles",
      files.map((file) => pathToFileURL(file).toString()),
    );
    vi.stubGlobal("fetch", f.fetch);
    const opened = vi.spyOn(fs, "openSync");
    syncBuiltinESMExports();
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      const openedRelated = () =>
        opened.mock.calls
          .map(([path]) => String(path))
          .filter((path) => files.map((file) => realpathSync(file)).includes(path));
      expect(openedRelated()).toEqual([]);
      const start = monotonicPerformance.now();
      await session.trigger("manual");
      const elapsed = monotonicPerformance.now() - start;
      expect(Number.isFinite(elapsed)).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(0);
      expect(openedRelated()).toHaveLength(5);
      expect(f.relatedFrom(0)).toHaveLength(5);
    } finally {
      session.dispose();
      opened.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("bounds unsuccessful closed-file reads while retaining unattempted recent identities", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    const files = Array.from({ length: 55 }, (_, index) => {
      const file = join(f.directory, `invalid${index}.ts`);
      writeFileSync(file, Buffer.from([0xff]));
      return file;
    });
    const realFiles = new Set(files.map((file) => realpathSync(file)));
    f.state.set(
      "openaiNextEdit.recentFiles",
      files.map((file) => pathToFileURL(file).toString()),
    );
    vi.stubGlobal("fetch", f.fetch);
    const opened = vi.spyOn(fs, "openSync");
    syncBuiltinESMExports();
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      const start = monotonicPerformance.now();
      await session.trigger("manual");
      const elapsed = monotonicPerformance.now() - start;
      const reads = opened.mock.calls
        .map(([path]) => String(path))
        .filter((path) => realFiles.has(path));
      expect(reads).toHaveLength(5);
      expect(f.relatedFrom(0)).toEqual([]);
      const saved = f.state.get("openaiNextEdit.recentFiles") as string[];
      const deferredFirst = pathToFileURL(files[5]).toString();
      const deferredSecond = pathToFileURL(files[6]).toString();
      expect(saved).toContain(deferredFirst);
      expect(saved).toContain(deferredSecond);
      expect(saved.indexOf(deferredFirst)).toBeLessThan(saved.indexOf(deferredSecond));
      expect(saved).not.toContain(pathToFileURL(files[0]).toString());
      expect(Number.isFinite(elapsed) && elapsed >= 0).toBe(true);
    } finally {
      session.dispose();
      opened.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it.each(["immediate", "deferred"] as const)(
    "retries typing when a %s remainder cannot publish against changed closed context",
    async (timing) => {
      vi.useFakeTimers();
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
      const initial = { line: 0, character: 1 },
        moved = { line: 0, character: 2 };
      f.h.editor.selection = { active: initial, start: initial, end: initial };
      const request = vi.fn().mockResolvedValue({ start: 1, end: 1, text: "next" });
      const session = createExtensionSession(f.h.api, f.h.context, { request });
      try {
        await session.trigger("manual");
        f.h.document.text = f.h.document.text.slice(0, 1) + "n" + f.h.document.text.slice(1);
        f.h.document.version++;
        writeFileSync(f.related.fsPath, "export const b = 'disk-new';");
        if (timing === "immediate")
          f.h.editor.selection = { active: moved, start: moved, end: moved };
        f.h.changes.fire({
          document: f.h.document,
          contentChanges: [{ rangeOffset: 1, rangeLength: 0, text: "n" }],
        });
        if (timing === "deferred") {
          f.h.editor.selection = { active: moved, start: moved, end: moved };
          f.h.selection.fire({ textEditor: f.h.editor });
        }
        await vi.advanceTimersByTimeAsync(300);
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        session.dispose();
        f.cleanup();
        vi.useRealTimers();
      }
    },
  );

  it("discards a late response when a closed related file changes on disk", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    let entered!: () => void, resolve!: (response: Response) => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const fetch = vi.fn(() => {
      entered();
      return new Promise<Response>((done) => {
        resolve = done;
      });
    });
    vi.stubGlobal("fetch", fetch);
    const events: any[] = [];
    const session = createExtensionSession(f.h.api, f.h.context, {
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      const work = session.trigger("manual");
      await started;
      const sameSizeRewrite = "export const b = 'disk-new';";
      expect(Buffer.byteLength(sameSizeRewrite)).toBe(
        Buffer.byteLength("export const b = 'disk-old';"),
      );
      writeFileSync(f.related.fsPath, sameSizeRewrite);
      resolve(
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: '{"edits":[{"kind":"edit","anchor":"x","occurrence":0,"replacement":"z"}]}',
                  },
                ],
              },
            ],
          }),
        ),
      );
      await work;
      expect(events.some((event) => event.stage === "provider-handoff")).toBe(false);
      await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(f.h.document.text).toContain("const x = b");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("rejects command acceptance if closed related context changes after preview", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    const body = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: '{"edits":[{"kind":"edit","anchor":"x","occurrence":0,"replacement":"z"}]}',
            },
          ],
        },
      ],
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
    const events: any[] = [];
    const session = createExtensionSession(f.h.api, f.h.context, {
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      expect(events.some((event) => event.stage === "provider-handoff")).toBe(true);
      writeFileSync(f.related.fsPath, "export const b = 'changed-after-preview';");
      await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(f.h.document.text).toContain("const x = b");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("does not advertise a native item after closed related context changes", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    const cursor = { line: 0, character: 1 };
    f.h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const session = createExtensionSession(f.h.api, f.h.context, {
      request: async () => ({ start: 1, end: 1, text: "x" }),
    });
    try {
      await session.trigger("manual");
      writeFileSync(f.related.fsPath, "export const b = 'changed-before-item';");
      expect(
        f.h.inlineProvider.provideInlineCompletionItems(
          f.h.document,
          cursor,
          {},
          { isCancellationRequested: false },
        ),
      ).toEqual([]);
      expect(f.h.document.text).toContain("const x = b");
    } finally {
      session.dispose();
      f.cleanup();
    }
  });

  it("does not read a previous workspace's recent file after switching roots", async () => {
    const f = recentFixture();
    const nextRoot = mkdtempSync(join(tmpdir(), "next-edit-other-root-"));
    const nextActive = join(nextRoot, "a.ts");
    writeFileSync(nextActive, "const x = 1;");
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    const rootUri = {
      scheme: "file",
      fsPath: nextRoot,
      toString: () => pathToFileURL(nextRoot).toString(),
    };
    const activeUri = {
      scheme: "file",
      fsPath: nextActive,
      toString: () => pathToFileURL(nextActive).toString(),
    };
    f.h.document.uri = activeUri;
    f.h.document.text = "const x = 1;";
    f.h.api.workspace.workspaceFolders = [
      { uri: rootUri, name: "other", index: 0 } as unknown as VSCode.WorkspaceFolder,
    ];
    f.h.api.workspace.getWorkspaceFolder = (() => ({
      uri: rootUri,
      name: "other",
      index: 0,
    })) as unknown as typeof f.h.api.workspace.getWorkspaceFolder;
    vi.stubGlobal("fetch", f.fetch);
    const opened = vi.spyOn(fs, "openSync");
    syncBuiltinESMExports();
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(opened.mock.calls.map(([path]) => String(path))).not.toContain(
        realpathSync(f.related.fsPath),
      );
      expect(f.relatedFrom(0)).toEqual([]);
      expect(JSON.stringify([...f.state])).not.toContain(f.related.toString());
    } finally {
      session.dispose();
      opened.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllGlobals();
      f.cleanup();
      rmSync(nextRoot, { recursive: true, force: true });
    }
  });

  it("keeps newer closed-file evidence independent from a superseded late response", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    let entered!: () => void, resolve!: (response: Response) => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const envelope = (replacement: string) =>
      new Response(
        JSON.stringify({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify({
                    edits: [{ kind: "edit", anchor: "x", occurrence: 0, replacement }],
                  }),
                },
              ],
            },
          ],
        }),
      );
    const fetch = vi
      .fn()
      .mockImplementationOnce(() => {
        entered();
        return new Promise<Response>((done) => {
          resolve = done;
        });
      })
      .mockResolvedValueOnce(envelope("z"));
    vi.stubGlobal("fetch", fetch);
    const events: any[] = [];
    const session = createExtensionSession(f.h.api, f.h.context, {
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      const old = session.trigger("manual");
      await started;
      writeFileSync(f.related.fsPath, "export const b = 'new-current';");
      const offset = f.h.document.text.length;
      f.h.document.text += "\n";
      f.h.document.version++;
      f.h.changes.fire({
        document: f.h.document,
        contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "\n" }],
      });
      await session.trigger("manual");
      resolve(envelope("stale"));
      await old;
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(events.filter((event) => event.stage === "provider-handoff")).toHaveLength(1);
      await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(f.h.document.text).toContain("const z = b");
      expect(f.h.document.text).not.toContain("stale");
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("does not publish a queued edit after closed context changes during a concurrent acceptance", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>((done) => {
      release = done;
    });
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const edit = f.h.editor.edit.bind(f.h.editor);
    f.h.editor.edit = vi.fn(async (builder) => {
      entered();
      await waiting;
      return edit(builder);
    });
    const request = vi.fn().mockResolvedValue({ start: 0, end: 1, text: "I", postApplyCursor: 0 });
    const session = createExtensionSession(f.h.api, f.h.context, { request });
    try {
      await session.trigger("manual");
      const before = f.h.document.text;
      const future = {
        ...session.snapshot()!,
        text: `I${before.slice(1)}`,
        version: 2,
        cursor: 0,
        selection: { start: 0, end: 0 },
      };
      expect(session.enqueue(future, { start: 1, end: 1, text: "!" })).toBe(true);
      const first = f.h.commands.get("openaiNextEdit.acceptSuggestion")!() as Promise<boolean>;
      await started;
      expect(await f.h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
      writeFileSync(f.related.fsPath, "export const b = 'changed-during-apply';");
      release();
      await first;
      await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(f.h.document.text).toBe(`I${before.slice(1)}`);
      expect(f.h.editor.edit).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledOnce();
    } finally {
      release();
      session.dispose();
      f.cleanup();
    }
  });

  it("records exact native acceptance but blocks its queued follow-up when closed context becomes stale", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    const cursor = { line: 0, character: 1 },
      moved = { line: 0, character: 2 };
    f.h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi.fn().mockResolvedValue({ start: 1, end: 1, text: "x" });
    const events: any[] = [];
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const session = createExtensionSession(f.h.api, f.h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      const [item] = f.h.inlineProvider.provideInlineCompletionItems(
        f.h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      expect(item).toBeDefined();
      const before = f.h.document.text,
        afterNative = `${before.slice(0, 1)}x${before.slice(1)}`;
      const future = {
        ...session.snapshot()!,
        version: 2,
        text: afterNative,
        cursor: 2,
        selection: { start: 2, end: 2 },
      };
      expect(session.enqueue(future, { start: 2, end: 2, text: "y" })).toBe(true);
      writeFileSync(f.related.fsPath, "export const b = 'changed-after-item';");
      f.h.document.text = afterNative;
      f.h.document.version++;
      f.h.changes.fire({
        document: f.h.document,
        contentChanges: [{ rangeOffset: 1, rangeLength: 0, text: "x" }],
      });
      f.h.editor.selection = { active: moved, start: moved, end: moved };
      f.h.selection.fire({ textEditor: f.h.editor });
      f.h.commands.get(item.command.command)!(...item.command.arguments);
      await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(f.h.document.text).toBe(afterNative);
      expect(classify).toHaveBeenCalledOnce();
      expect(classify.mock.results[0].value).toBe(true);
      expect(events.filter((event) => event.stage === "accepted")).toHaveLength(1);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      classify.mockRestore();
      f.cleanup();
    }
  });

  it("measures bounded five-file closed-context collection without a latency gate", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    const fileText = fixtureAscii(1_000_000, "extension-five-file-read");
    const files = Array.from({ length: 5 }, (_, index) => {
      const file = join(f.directory, `measure${index}.ts`);
      writeFileSync(file, fileText);
      return file;
    });
    f.h.document.text = files.map((_, index) => `import "./measure${index}";`).join("\n");
    writeFileSync(f.active.fsPath, f.h.document.text);
    f.state.set(
      "openaiNextEdit.recentFiles",
      files.map((file) => pathToFileURL(file).toString()),
    );
    const request = vi.fn().mockResolvedValue(undefined);
    const opened = vi.spyOn(fs, "openSync"),
      read = vi.spyOn(fs, "readSync");
    syncBuiltinESMExports();
    const session = createExtensionSession(f.h.api, f.h.context, { request });
    try {
      const expected = new Set(files.map((file) => realpathSync(file)));
      const start = monotonicPerformance.now();
      await session.trigger("manual");
      const elapsedMs = monotonicPerformance.now() - start;
      const relatedOpens = opened.mock.calls.flatMap(([path], index) =>
        expected.has(String(path)) ? [opened.mock.results[index].value] : [],
      );
      const descriptors = new Set(relatedOpens);
      const bytesRead = read.mock.calls.reduce(
        (total, [fd], index) =>
          total +
          (descriptors.has(fd) && typeof read.mock.results[index].value === "number"
            ? read.mock.results[index].value
            : 0),
        0,
      );
      expect(relatedOpens).toHaveLength(5);
      expect(bytesRead).toBe(5_000_000);
      expect(Number.isFinite(elapsedMs) && elapsedMs >= 0).toBe(true);
      expect(request).toHaveBeenCalledOnce();
      process.stdout.write(
        `${JSON.stringify({ measurement: "recent-context-measurement", sampleCount: 1, clock: "node:perf_hooks performance.now", boundary: "manual trigger to settled controlled request", elapsedMs, closedFiles: relatedOpens.length, bytesRead })}\n`,
      );
    } finally {
      session.dispose();
      opened.mockRestore();
      read.mockRestore();
      syncBuiltinESMExports();
      f.cleanup();
    }
  });

  it("rejects a recent file replaced by a FIFO before attempting to open it", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    rmSync(f.related.fsPath);
    execFileSync("/usr/bin/mkfifo", [f.related.fsPath], { timeout: 1000 });
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    vi.stubGlobal("fetch", f.fetch);
    const path = realpathSync(f.related.fsPath),
      original = fs.openSync;
    const opened = vi.spyOn(fs, "openSync").mockImplementation(((
      file: fs.PathLike,
      ...args: unknown[]
    ) => {
      if (String(file) === path) throw new Error("FIFO must not be opened");
      return Reflect.apply(original, fs, [file, ...args]);
    }) as typeof fs.openSync);
    syncBuiltinESMExports();
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(opened.mock.calls.map(([file]) => String(file))).not.toContain(path);
      expect(f.relatedFrom(0)).toEqual([]);
    } finally {
      session.dispose();
      opened.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("opens closed files nonblocking and rejects a descriptor that changes to a non-file", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    vi.stubGlobal("fetch", f.fetch);
    const path = realpathSync(f.related.fsPath),
      originalOpen = fs.openSync,
      originalStat = fs.fstatSync;
    let targetFd: number | undefined;
    const opened = vi.spyOn(fs, "openSync").mockImplementation(((
      file: fs.PathLike,
      ...args: unknown[]
    ) => {
      const fd = Reflect.apply(originalOpen, fs, [file, ...args]);
      if (String(file) === path) targetFd = fd;
      return fd;
    }) as typeof fs.openSync);
    const stat = vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, ...args: unknown[]) => {
      const result = Reflect.apply(originalStat, fs, [fd, ...args]);
      return fd === targetFd
        ? Object.assign(Object.create(Object.getPrototypeOf(result)), result, {
            isFile: () => false,
          })
        : result;
    }) as typeof fs.fstatSync);
    syncBuiltinESMExports();
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      const call = opened.mock.calls.find(([file]) => String(file) === path);
      expect(call).toBeDefined();
      expect((Number(call![1]) & fs.constants.O_NONBLOCK) !== 0).toBe(true);
      expect(f.relatedFrom(0)).toEqual([]);
    } finally {
      session.dispose();
      opened.mockRestore();
      stat.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it.each(["exclusion", "workspace roots"] as const)(
    "purges recent identities and history when %s changes",
    async (change) => {
      const f = recentFixture();
      const outside = mkdtempSync(join(tmpdir(), "next-edit-new-root-"));
      const record = vi.spyOn(HistoryTracker.prototype, "record");
      let filtered!: () => void;
      let waitingForPrune = false;
      const filteredWrite = new Promise<void>((resolve) => {
        filtered = resolve;
      });
      const update = f.h.context.workspaceState.update;
      f.h.context.workspaceState.update = async (key, value) => {
        await update(key, value);
        if (waitingForPrune && Array.isArray(value) && !value.includes(f.related.toString()))
          filtered();
      };
      vi.stubGlobal("fetch", f.fetch);
      const session = createExtensionSession(f.h.api, f.h.context);
      try {
        await session.trigger("manual");
        expect(JSON.stringify([...f.state])).toContain(f.related.toString());
        const before = f.openRelated.text;
        f.openRelated.text = "export const b = 'edited';";
        f.openRelated.version++;
        f.h.changes.fire({
          document: f.openRelated,
          contentChanges: [
            { rangeOffset: 0, rangeLength: before.length, text: f.openRelated.text },
          ],
        });
        const tracker = record.mock.contexts.at(-1) as HistoryTracker;
        expect(tracker.getRecords().some((item) => item.fileId === f.related.toString())).toBe(
          true,
        );
        if (change === "exclusion") {
          const offset = f.h.document.text.length;
          f.h.document.text += ";";
          f.h.document.version++;
          f.h.changes.fire({
            document: f.h.document,
            contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: ";" }],
          });
          expect(tracker.getRecords().some((item) => item.fileId === f.active.toString())).toBe(
            true,
          );
        }
        const originalFolders = f.h.api.workspace.workspaceFolders;
        waitingForPrune = true;
        if (change === "exclusion") {
          f.h.settings.exclusions = ["b.ts"];
          f.h.configuration.fire({ affectsConfiguration: () => true });
        } else {
          const uri = {
            scheme: "file",
            fsPath: outside,
            toString: () => pathToFileURL(outside).toString(),
          };
          f.h.api.workspace.workspaceFolders = [
            { uri, name: "other", index: 0 } as unknown as VSCode.WorkspaceFolder,
          ];
          f.h.folders.fire({ added: [], removed: [] });
        }
        await filteredWrite;
        expect(JSON.stringify([...f.state])).not.toContain(f.related.toString());
        expect(tracker.getRecords().some((item) => item.fileId === f.related.toString())).toBe(
          false,
        );
        if (change === "exclusion") {
          expect(tracker.getRecords().some((item) => item.fileId === f.active.toString())).toBe(
            true,
          );
          f.h.settings.exclusions = [];
          f.h.configuration.fire({ affectsConfiguration: () => true });
        } else {
          f.h.api.workspace.workspaceFolders = originalFolders;
          f.h.folders.fire({ added: [], removed: [] });
        }
        await session.trigger("manual");
        expect(tracker.getRecords().some((item) => item.fileId === f.related.toString())).toBe(
          false,
        );
      } finally {
        session.dispose();
        record.mockRestore();
        vi.unstubAllGlobals();
        f.cleanup();
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.each(["provider", "navigation"] as const)(
    "does not expose a stale preview through %s after closed context changes",
    async (path) => {
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
      const body = {
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: '{"edits":[{"kind":"edit","anchor":"x","occurrence":0,"replacement":"z"}]}',
              },
            ],
          },
        ],
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
      const session = createExtensionSession(f.h.api, f.h.context);
      try {
        await session.trigger("manual");
        const items = () =>
          f.h.editProvider.provideInlineCompletionItems(
            f.h.document,
            f.h.editor.selection.active,
            {},
            { isCancellationRequested: false },
          );
        expect(items()).toHaveLength(1);
        writeFileSync(f.related.fsPath, "export const b = 'changed-before-navigation';");
        if (path === "provider") expect(items()).toEqual([]);
        else {
          const target = { line: 0, character: 0 };
          f.h.editor.selection = { active: target, start: target, end: target };
          await Promise.all(f.h.selection.fire({ textEditor: f.h.editor, kind: undefined }));
        }
        expect(f.h.commands.get("openaiNextEdit.navigateSuggestion")!()).toBe(false);
        expect(f.h.editor.revealRange).not.toHaveBeenCalled();
        await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(f.h.document.text).toContain("const x = b");
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        f.cleanup();
      }
    },
  );

  it("never reads an excluded open document for history and does not resurrect excluded edits", async () => {
    const f = recentFixture();
    f.h.settings.exclusions = ["b.ts"];
    const getText = vi.spyOn(f.openRelated, "getText");
    const record = vi.spyOn(HistoryTracker.prototype, "record");
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      f.h.opened.fire(f.openRelated);
      const before = f.openRelated.text;
      f.openRelated.text = "export const b = 'excluded-edit';";
      f.openRelated.version++;
      f.h.changes.fire({
        document: f.openRelated,
        contentChanges: [{ rangeOffset: 0, rangeLength: before.length, text: f.openRelated.text }],
      });
      expect(getText).not.toHaveBeenCalled();
      expect(record.mock.calls.some(([event]) => event.fileId === f.related.toString())).toBe(
        false,
      );
      f.h.settings.exclusions = [];
      f.h.configuration.fire({ affectsConfiguration: () => true });
      await session.trigger("manual");
      expect(record.mock.calls.some(([event]) => event.fileId === f.related.toString())).toBe(
        false,
      );
      expect(JSON.stringify([...f.state])).not.toContain("excluded-edit");
    } finally {
      session.dispose();
      getText.mockRestore();
      record.mockRestore();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("classifies a late native acknowledgment after closed context changes without clearing a newer preview", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    const cursor = { line: 0, character: 1 },
      moved = { line: 0, character: 2 };
    f.h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const request = vi.fn().mockResolvedValue({ start: 1, end: 1, text: "x" });
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const events: any[] = [];
    const session = createExtensionSession(f.h.api, f.h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      const [item] = f.h.inlineProvider.provideInlineCompletionItems(
        f.h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      const before = f.h.document.text,
        afterNative = `${before.slice(0, 1)}x${before.slice(1)}`;
      const future = {
        ...session.snapshot()!,
        version: 2,
        text: afterNative,
        cursor: 2,
        selection: { start: 2, end: 2 },
      };
      expect(session.enqueue(future, { start: 2, end: 2, text: "y" })).toBe(true);
      f.h.document.text = afterNative;
      f.h.document.version++;
      f.h.changes.fire({
        document: f.h.document,
        contentChanges: [{ rangeOffset: 1, rangeLength: 0, text: "x" }],
      });
      f.h.editor.selection = { active: moved, start: moved, end: moved };
      f.h.selection.fire({ textEditor: f.h.editor });
      writeFileSync(f.related.fsPath, "export const b = 'changed-after-native';");
      expect(session.publish(session.snapshot()!, { start: 2, end: 2, text: "z" })).toBe(true);
      f.h.commands.get(item.command.command)!(...item.command.arguments);
      expect(classify).toHaveBeenCalledOnce();
      expect(classify.mock.results[0].value).toBe(true);
      await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(f.h.document.text).toBe(`${before.slice(0, 1)}xz${before.slice(1)}`);
      expect(events.filter((event) => event.stage === "accepted")).toHaveLength(2);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      classify.mockRestore();
      f.cleanup();
    }
  });

  it.each(["related", "active"] as const)(
    "retains native provenance only for an allowed target after %s becomes excluded",
    async (excluded) => {
      const f = recentFixture();
      const cursor = { line: 0, character: 1 },
        moved = { line: 0, character: 2 };
      f.h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
      const events: any[] = [];
      const session = createExtensionSession(f.h.api, f.h.context, {
        request: async () => ({ start: 1, end: 1, text: "x" }),
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        const [item] = f.h.inlineProvider.provideInlineCompletionItems(
          f.h.document,
          cursor,
          {},
          { isCancellationRequested: false },
        );
        const before = f.h.document.text,
          afterNative = `${before.slice(0, 1)}x${before.slice(1)}`;
        const future = {
          ...session.snapshot()!,
          text: afterNative,
          version: 2,
          cursor: 2,
          selection: { start: 2, end: 2 },
        };
        expect(session.enqueue(future, { start: 2, end: 2, text: "y" })).toBe(true);
        f.h.document.text = afterNative;
        f.h.document.version++;
        f.h.changes.fire({
          document: f.h.document,
          contentChanges: [{ rangeOffset: 1, rangeLength: 0, text: "x" }],
        });
        f.h.editor.selection = { active: moved, start: moved, end: moved };
        f.h.selection.fire({ textEditor: f.h.editor });
        f.h.settings.exclusions = [excluded === "related" ? "b.ts" : "a.ts"];
        f.h.configuration.fire({ affectsConfiguration: () => true });
        f.h.commands.get(item.command.command)!(...item.command.arguments);
        expect(classify).toHaveBeenCalledTimes(excluded === "related" ? 1 : 0);
        if (excluded === "related") expect(classify.mock.results[0].value).toBe(true);
        expect(events.filter((event) => event.stage === "accepted")).toHaveLength(
          excluded === "related" ? 1 : 0,
        );
        await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(f.h.document.text).toBe(afterNative);
      } finally {
        session.dispose();
        classify.mockRestore();
        f.cleanup();
      }
    },
  );

  it.each(["no active editor", "excluded active editor"] as const)(
    "prunes disallowed persisted identities at startup with %s without reading closed content",
    async (state) => {
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      const c = join(f.directory, "c.ts"),
        d = join(f.directory, "d.ts");
      writeFileSync(c, "export const c = 1;");
      writeFileSync(d, "export const d = 2;");
      const cUri = pathToFileURL(c).toString(),
        dUri = pathToFileURL(d).toString();
      f.state.set("openaiNextEdit.recentFiles", [f.related.toString(), cUri, dUri]);
      let filtered!: () => void;
      const filteredWrite = new Promise<void>((resolve) => {
        filtered = resolve;
      });
      const update = f.h.context.workspaceState.update;
      f.h.context.workspaceState.update = async (key, value) => {
        await update(key, value);
        if (Array.isArray(value) && !value.includes(f.related.toString())) filtered();
      };
      f.h.settings.exclusions = state === "excluded active editor" ? ["a.ts", "b.ts"] : ["b.ts"];
      if (state === "no active editor") f.h.api.window.activeTextEditor = undefined;
      const opened = vi.spyOn(fs, "openSync");
      syncBuiltinESMExports();
      const session = createExtensionSession(f.h.api, f.h.context);
      try {
        await filteredWrite;
        expect(f.state.get("openaiNextEdit.recentFiles")).toEqual([cUri, dUri]);
        const closedPaths = new Set([f.related.fsPath, c, d].map((path) => realpathSync(path)));
        expect(opened.mock.calls.some(([path]) => closedPaths.has(String(path)))).toBe(false);
      } finally {
        session.dispose();
        opened.mockRestore();
        syncBuiltinESMExports();
        f.cleanup();
      }
    },
  );

  it("skips a closed file containing NUL bytes", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    writeFileSync(f.related.fsPath, Buffer.from([0x61, 0, 0x62]));
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(f.relatedFrom(0)).toEqual([]);
    } finally {
      session.dispose();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it.each(["replace after open", "grow during read"] as const)(
    "rejects a closed file that changes %s",
    async (race) => {
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
      vi.stubGlobal("fetch", f.fetch);
      const target = realpathSync(f.related.fsPath),
        originalOpen = fs.openSync,
        originalRead = fs.readSync;
      let fd: number | undefined,
        changed = false;
      const opened = vi.spyOn(fs, "openSync").mockImplementation(((
        path: fs.PathLike,
        ...args: unknown[]
      ) => {
        const result = Reflect.apply(originalOpen, fs, [path, ...args]);
        if (String(path) === target && fd === undefined) {
          fd = result;
          if (race === "replace after open") {
            changed = true;
            renameSync(target, `${target}.old`);
            writeFileSync(target, "replacement");
          }
        }
        return result;
      }) as typeof fs.openSync);
      const read = vi.spyOn(fs, "readSync").mockImplementation(((
        descriptor: number,
        ...args: unknown[]
      ) => {
        const count = Reflect.apply(originalRead, fs, [descriptor, ...args]);
        if (race === "grow during read" && descriptor === fd && !changed) {
          changed = true;
          appendFileSync(target, "growth");
        }
        return count;
      }) as typeof fs.readSync);
      syncBuiltinESMExports();
      const session = createExtensionSession(f.h.api, f.h.context);
      try {
        await session.trigger("manual");
        expect(changed).toBe(true);
        expect(f.relatedFrom(0)).toEqual([]);
      } finally {
        session.dispose();
        opened.mockRestore();
        read.mockRestore();
        syncBuiltinESMExports();
        vi.unstubAllGlobals();
        f.cleanup();
      }
    },
  );

  it("does not open a recent file removed just before context collection", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    const original = contextModule.collectContext;
    const collect = vi.spyOn(contextModule, "collectContext").mockImplementation((...args) => {
      rmSync(f.related.fsPath, { force: true });
      return original(...args);
    });
    const opened = vi.spyOn(fs, "openSync");
    syncBuiltinESMExports();
    vi.stubGlobal("fetch", f.fetch);
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(f.relatedFrom(0)).toEqual([]);
      expect(opened.mock.calls.map(([path]) => String(path))).not.toContain(f.related.fsPath);
    } finally {
      session.dispose();
      collect.mockRestore();
      opened.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it.each(["retarget", "parse failure"] as const)(
    "rejects a preview when its closed-file identity changes: %s",
    async (change) => {
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
      const body = {
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: '{"edits":[{"kind":"edit","anchor":"x","occurrence":0,"replacement":"z"}]}',
              },
            ],
          },
        ],
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
      const session = createExtensionSession(f.h.api, f.h.context);
      const parse = f.h.api.Uri.parse;
      try {
        await session.trigger("manual");
        expect(
          f.h.editProvider.provideInlineCompletionItems(
            f.h.document,
            f.h.editor.selection.active,
            {},
            { isCancellationRequested: false },
          ),
        ).toHaveLength(1);
        if (change === "retarget") {
          const replacement = join(f.directory, "replacement.ts");
          writeFileSync(replacement, "changed");
          renameSync(f.related.fsPath, `${f.related.fsPath}.old`);
          symlinkSync(replacement, f.related.fsPath);
        } else {
          f.h.api.Uri.parse = ((value: string) => {
            if (value === f.related.toString()) throw new Error("invalid URI");
            return parse(value);
          }) as typeof parse;
        }
        await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(f.h.document.text).toContain("const x = b");
      } finally {
        f.h.api.Uri.parse = parse;
        session.dispose();
        vi.unstubAllGlobals();
        f.cleanup();
      }
    },
  );

  it("suppresses a speculative result if its closed context changes before completion", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    const cursor = { line: 0, character: 1 };
    f.h.editor.selection = { active: cursor, start: cursor, end: cursor };
    let entered!: () => void,
      resolve!: (edit: { start: number; end: number; text: string }) => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 1, end: 1, text: "x" })
      .mockImplementationOnce(() => {
        entered();
        return new Promise((done) => {
          resolve = done;
        });
      });
    const events: any[] = [];
    const session = createExtensionSession(f.h.api, f.h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    try {
      await session.trigger("manual");
      await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await started;
      writeFileSync(f.related.fsPath, "export const b = 'disk-new';");
      resolve({ start: 0, end: 1, text: "I" });
      await new Promise<void>((done) => setImmediate(done));
      expect(events).toContainEqual(
        expect.objectContaining({ scopeKind: "speculative", stage: "validation", reason: "stale" }),
      );
    } finally {
      session.dispose();
      f.cleanup();
    }
  });

  it("does not publish a speculative hit whose closed context changes during lookup", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    const cursor = { line: 0, character: 1 };
    f.h.editor.selection = { active: cursor, start: cursor, end: cursor };
    let entered!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 1, end: 1, text: "x" })
      .mockImplementationOnce(async () => {
        entered();
        return { start: 0, end: 1, text: "I" };
      });
    const events: any[] = [];
    let changed = false;
    const session = createExtensionSession(f.h.api, f.h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
        if (
          event.scopeKind === "automatic" &&
          event.stage === "anticipation" &&
          event.reason === "reused" &&
          !changed
        ) {
          changed = true;
          writeFileSync(f.related.fsPath, "export const b = 'disk-new';");
        }
      },
    });
    try {
      await session.trigger("manual");
      await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await started;
      await new Promise<void>((done) => setImmediate(done));
      const target = { line: 1, character: 0 };
      f.h.editor.selection = { active: target, start: target, end: target };
      await session.trigger("automatic");
      expect(changed).toBe(true);
      const lookup = events.find(
        (event) => event.scopeKind === "automatic" && event.stage === "anticipation",
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          stage: "invalidation",
          reason: "stale",
          requestId: lookup.requestId,
        }),
      );
      await f.h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(f.h.document.text.startsWith("ix")).toBe(true);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      session.dispose();
      f.cleanup();
    }
  });

  it("fails closed on URI parsing errors while pruning history and native receipts", async () => {
    const h = setup();
    const cursor = { line: 0, character: 3 },
      moved = { line: 0, character: 4 };
    h.editor.selection = { active: cursor, start: cursor, end: cursor };
    const classify = vi.spyOn(HistoryTracker.prototype, "classifyAssistant");
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request: async () => ({ start: 3, end: 3, text: "x" }),
      observeDiagnostic: (event) => {
        events.push(event);
      },
    });
    const parse = h.api.Uri.parse;
    try {
      await session.trigger("manual");
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a😀xbc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 3, rangeLength: 0, text: "x" }],
      });
      h.editor.selection = { active: moved, start: moved, end: moved };
      h.selection.fire({ textEditor: h.editor });
      h.api.Uri.parse = ((value: string) => {
        if (value === h.document.uri.toString()) throw new Error("bad URI");
        return parse(value);
      }) as typeof parse;
      expect(() => h.configuration.fire({ affectsConfiguration: () => true })).not.toThrow();
      h.api.Uri.parse = parse;
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(classify).not.toHaveBeenCalled();
      expect(events.some((event) => event.stage === "accepted")).toBe(false);
    } finally {
      h.api.Uri.parse = parse;
      session.dispose();
      classify.mockRestore();
    }
  });

  it("invalidates a preview when the active editor closes", async () => {
    const h = setup();
    const request = vi.fn().mockResolvedValue({ start: 0, end: 1, text: "A" });
    const session = createExtensionSession(h.api, h.context, { request });
    try {
      await session.trigger("manual");
      h.api.window.activeTextEditor = undefined;
      h.active.fire(undefined);
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      expect(h.document.text).toBe("a😀bc");
    } finally {
      session.dispose();
    }
  });

  it("does not read excluded open files when a history budget change rebuilds history", () => {
    const f = recentFixture();
    f.h.settings.exclusions = ["b.ts"];
    const read = vi.spyOn(f.openRelated, "getText");
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      read.mockClear();
      f.h.settings.historyRecords = 1;
      f.h.configuration.fire({ affectsConfiguration: () => true });
      expect(read).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      read.mockRestore();
      f.cleanup();
    }
  });

  it.each(["O_NONBLOCK", "O_NOFOLLOW"] as const)(
    "does not open closed files when the host lacks %s",
    async (missingFlag) => {
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
      const opened = vi.spyOn(fs, "openSync");
      syncBuiltinESMExports();
      vi.stubGlobal("fetch", f.fetch);
      vi.doMock("node:fs", async (importOriginal) => {
        const actual = await importOriginal<typeof import("node:fs")>();
        return { ...actual, constants: { ...actual.constants, [missingFlag]: undefined } };
      });
      vi.resetModules();
      try {
        const { createSession } = await import("../src/platform/session.js");
        const session = createSession(f.h.api, f.h.context, {});
        try {
          await session.trigger("manual");
          expect(f.relatedFrom(0)).toEqual([]);
          expect(opened.mock.calls.map(([path]) => String(path))).not.toContain(
            realpathSync(f.related.fsPath),
          );
        } finally {
          session.dispose();
        }
      } finally {
        vi.doUnmock("node:fs");
        vi.resetModules();
        opened.mockRestore();
        syncBuiltinESMExports();
        vi.unstubAllGlobals();
        f.cleanup();
      }
    },
  );

  it("preserves a reentrant command acceptance when a failed native acknowledgment cancels speculation", async () => {
    const h = setup();
    h.document.text = "a\nnext";
    const firstCursor = { line: 0, character: 1 };
    h.editor.selection = { active: firstCursor, start: firstCursor, end: firstCursor };
    let speculativeEntered!: () => void, finishSpeculation!: (value: undefined) => void;
    const started = new Promise<void>((done) => {
      speculativeEntered = done;
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ start: 1, end: 1, text: "!" })
      .mockImplementationOnce(() => {
        speculativeEntered();
        return new Promise<undefined>((done) => {
          finishSpeculation = done;
        });
      });
    let nested: Promise<boolean> | undefined,
      callbackRan = false;
    const events: any[] = [];
    const session = createExtensionSession(h.api, h.context, {
      request,
      observeDiagnostic: (event) => {
        events.push(event);
        if (event.scopeKind !== "speculative" || event.stage !== "invalidation" || callbackRan)
          return;
        callbackRan = true;
        expect(session.publish(session.snapshot()!, { start: 2, end: 2, text: "z" })).toBe(true);
        nested = h.commands.get("openaiNextEdit.acceptSuggestion")!() as Promise<boolean>;
      },
    });
    try {
      await session.trigger("manual");
      await h.commands.get("openaiNextEdit.acceptSuggestion")!();
      await started;
      const cursor = { line: 0, character: 2 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      expect(session.publish(session.snapshot()!, { start: 2, end: 2, text: "x" })).toBe(true);
      const [item] = h.inlineProvider.provideInlineCompletionItems(
        h.document,
        cursor,
        {},
        { isCancellationRequested: false },
      );
      h.document.text = "a!x\nnext";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 2, rangeLength: 0, text: "x" }],
      });
      h.commands.get(item.command.command)!(...item.command.arguments);
      expect(callbackRan).toBe(true);
      expect(nested).toBeDefined();
      finishSpeculation(undefined);
      expect(await nested).toBe(true);
      expect(h.document.text).toBe("a!zx\nnext");
    } finally {
      session.dispose();
    }
  });

  it("rejects a path replaced after descriptor metadata is captured", async () => {
    const f = recentFixture();
    f.docs.splice(f.docs.indexOf(f.openRelated), 1);
    f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
    vi.stubGlobal("fetch", f.fetch);
    const path = realpathSync(f.related.fsPath),
      originalOpen = fs.openSync,
      originalStat = fs.fstatSync;
    let targetFd: number | undefined,
      replaced = false;
    const opened = vi.spyOn(fs, "openSync").mockImplementation(((
      file: fs.PathLike,
      ...args: unknown[]
    ) => {
      const fd = Reflect.apply(originalOpen, fs, [file, ...args]);
      if (String(file) === path && targetFd === undefined) targetFd = fd;
      return fd;
    }) as typeof fs.openSync);
    const stat = vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, ...args: unknown[]) => {
      const captured = Reflect.apply(originalStat, fs, [fd, ...args]);
      if (fd === targetFd && !replaced) {
        replaced = true;
        renameSync(path, `${path}.old`);
        writeFileSync(path, "replacement");
      }
      return captured;
    }) as typeof fs.fstatSync);
    syncBuiltinESMExports();
    const session = createExtensionSession(f.h.api, f.h.context);
    try {
      await session.trigger("manual");
      expect(replaced).toBe(true);
      expect(f.relatedFrom(0)).toEqual([]);
    } finally {
      session.dispose();
      opened.mockRestore();
      stat.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllGlobals();
      f.cleanup();
    }
  });

  it("skips a history record whose URI parser fails during request preparation", async () => {
    const h = setup();
    const record = vi.spyOn(HistoryTracker.prototype, "record");
    const response = {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: '{"edits":[]}' }],
        },
      ],
    };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(response)));
    vi.stubGlobal("fetch", fetch);
    const session = createExtensionSession(h.api, h.context);
    const parse = h.api.Uri.parse;
    try {
      h.document.text = "b😀bc";
      h.document.version++;
      h.changes.fire({
        document: h.document,
        contentChanges: [{ rangeOffset: 0, rangeLength: 1, text: "b" }],
      });
      const tracker = record.mock.contexts.at(-1) as HistoryTracker;
      expect(tracker.getRecords()).toHaveLength(1);
      const getRecords = HistoryTracker.prototype.getRecords;
      vi.spyOn(HistoryTracker.prototype, "getRecords").mockImplementation(function (
        this: HistoryTracker,
      ) {
        return getRecords.call(this).map((entry) => ({ ...entry, fileId: "invalid-history-uri" }));
      });
      let failures = 0;
      h.api.Uri.parse = ((value: string) => {
        if (value === "invalid-history-uri") {
          failures++;
          throw new Error("bad URI");
        }
        return parse(value);
      }) as typeof parse;
      await session.trigger("manual");
      expect(failures).toBeGreaterThanOrEqual(1);
      expect(fetch).toHaveBeenCalledOnce();
      expect(String(fetch.mock.calls[0][1].body)).not.toContain("removedText");
    } finally {
      h.api.Uri.parse = parse;
      session.dispose();
      record.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  describe("session late coverage", () => {
    it("does not clear a newer typed-remainder validation when an older one settles", async () => {
      const h = setup();
      h.document.text = "";
      const initial = { line: 0, character: 0 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const response = (text: string) =>
        new Response(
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
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(response("ab;"))
        .mockResolvedValue(response("abc;"));
      vi.stubGlobal("fetch", fetch);
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      let resolveFirst!: (
        result: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
      ) => void;
      let resolveSecond!: (
        result: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
      ) => void;
      const firstValidation = new Promise<
        Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
      >((done) => {
        resolveFirst = done;
      });
      const secondValidation = new Promise<
        Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
      >((done) => {
        resolveSecond = done;
      });
      const session = createExtensionSession(h.api, h.context);
      const firstPosition = { line: 0, character: 1 };
      const secondPosition = { line: 0, character: 2 };
      const provideSecond = () =>
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          secondPosition,
          {},
          { isCancellationRequested: false },
        );
      try {
        await session.trigger("manual");
        expect(fetch).toHaveBeenCalledOnce();

        comparison.mockReturnValueOnce(firstValidation);
        h.document.text = "a";
        h.document.version++;
        h.editor.selection = { active: firstPosition, start: firstPosition, end: firstPosition };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: "a" }],
        });
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledTimes(2));

        await session.trigger("manual");
        expect(fetch).toHaveBeenCalledTimes(2);
        comparison.mockReturnValueOnce(secondValidation);
        h.document.text = "ab";
        h.document.version++;
        h.editor.selection = { active: secondPosition, start: secondPosition, end: secondPosition };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 1, rangeLength: 0, text: "b" }],
        });
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledTimes(4));

        resolveFirst({ status: "pass", introduced: [] });
        await Promise.resolve();
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 1,
          },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        resolveSecond({ status: "pass", introduced: [] });
        await vi.waitFor(() => expect(provideSecond()).toHaveLength(1));
        expect(provideSecond()[0].insertText).toBe("c;");
      } finally {
        session.dispose();
        comparison.mockRestore();
        vi.unstubAllGlobals();
      }
    });

    it("does not present a newer continuation before its validation settles", async () => {
      const h = setup();
      h.document.text = "";
      const initial = { line: 0, character: 0 };
      h.editor.selection = { active: initial, start: initial, end: initial };
      const response = (text: string) =>
        new Response(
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
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(response("first"))
        .mockResolvedValue(response("xsecond"));
      vi.stubGlobal("fetch", fetch);
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      let resolveFirst!: (
        result: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
      ) => void;
      let resolveSecond!: (
        result: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
      ) => void;
      const firstValidation = new Promise<
        Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
      >((done) => {
        resolveFirst = done;
      });
      const secondValidation = new Promise<
        Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
      >((done) => {
        resolveSecond = done;
      });
      comparison.mockReturnValueOnce(firstValidation).mockReturnValueOnce(secondValidation);
      const createAcceptance = acceptanceModule.createAcceptanceController;
      let downstreamAccept: ReturnType<typeof vi.fn<() => Promise<boolean>>> | undefined;
      const acceptanceSpy = vi
        .spyOn(acceptanceModule, "createAcceptanceController")
        .mockImplementation((host) => {
          const controller = createAcceptance(host);
          downstreamAccept = vi.fn<() => Promise<boolean>>(controller.accept);
          return { ...controller, accept: downstreamAccept };
        });
      const session = createExtensionSession(h.api, h.context);
      try {
        const first = session.trigger("manual");
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledOnce());

        h.document.text = "x";
        h.document.version++;
        const moved = { line: 0, character: 1 };
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: "x" }],
        });
        h.selection.fire({ textEditor: h.editor });
        const second = session.trigger("manual");
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledTimes(2));
        expect(fetch).toHaveBeenCalledTimes(2);

        resolveFirst({ status: "pass", introduced: [] });
        await first;
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
        expect(downstreamAccept).not.toHaveBeenCalled();
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            moved,
            {},
            { isCancellationRequested: false },
          ),
        ).toEqual([]);

        resolveSecond({ status: "pass", introduced: [] });
        await second;
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            moved,
            {},
            { isCancellationRequested: false },
          ),
        ).toHaveLength(1);
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        expect(downstreamAccept).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
        acceptanceSpy.mockRestore();
        comparison.mockRestore();
        vi.unstubAllGlobals();
      }
    });

    it("keeps a pending FIM request current when active diagnostics change", async () => {
      vi.useFakeTimers();
      const { h, offset, started, fetch, finish, session } = delayedCompletionFixture();
      const moved = { line: 0, character: offset + 1 };
      try {
        const work = session.trigger("manual");
        await started;
        h.document.text += "a";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 1,
          },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        expect(fetch.mock.calls[0]![1].signal.aborted).toBe(false);
        finish();
        await work;
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("blocks acceptance while a typed FIM remainder is being validated", async () => {
      vi.useFakeTimers();
      const createAcceptance = acceptanceModule.createAcceptanceController;
      let downstreamAccept: ReturnType<typeof vi.fn<() => Promise<boolean>>> | undefined;
      const acceptanceSpy = vi
        .spyOn(acceptanceModule, "createAcceptanceController")
        .mockImplementation((host) => {
          const controller = createAcceptance(host);
          downstreamAccept = vi.fn<() => Promise<boolean>>(controller.accept);
          return { ...controller, accept: downstreamAccept };
        });
      const { h, offset, started, finish, session } = delayedCompletionFixture();
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      let resolve!: (
        result: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
      ) => void;
      const pending = new Promise<
        Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
      >((done) => {
        resolve = done;
      });
      const moved = { line: 0, character: offset + 1 };
      try {
        const work = session.trigger("manual");
        await started;
        finish();
        await work;

        comparison.mockReturnValueOnce(pending);
        h.document.text += "a";
        h.document.version++;
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledTimes(2));

        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 1,
          },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(false);
        expect(downstreamAccept).not.toHaveBeenCalled();

        resolve({ status: "pass", introduced: [] });
        await vi.waitFor(() =>
          expect(
            h.inlineProvider.provideInlineCompletionItems(
              h.document,
              moved,
              {},
              { isCancellationRequested: false },
            ),
          ).toHaveLength(1),
        );
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        expect(downstreamAccept).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
        acceptanceSpy.mockRestore();
        comparison.mockRestore();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("retries an immediate FIM remainder when closed context changes during validation", async () => {
      vi.useFakeTimers();
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
      f.h.document.text = 'import { b } from "./b";\nconst value = ';
      const offset = f.h.document.text.length;
      const initial = { line: 1, character: 14 };
      const moved = { line: 1, character: 15 };
      f.h.editor.selection = { active: initial, start: initial, end: initial };
      const completion = new Response(
        JSON.stringify({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "const value = a+b;" }],
            },
          ],
        }),
      );
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(completion)
        .mockResolvedValue(new Response(JSON.stringify({ status: "completed", output: [] })));
      vi.stubGlobal("fetch", fetch);
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      let resolve!: (
        result: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
      ) => void;
      const pending = new Promise<
        Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
      >((done) => {
        resolve = done;
      });
      const session = createExtensionSession(f.h.api, f.h.context);
      try {
        await session.trigger("manual");
        expect(fetch).toHaveBeenCalledOnce();
        comparison.mockReturnValueOnce(pending);
        f.h.document.text += "a";
        f.h.document.version++;
        f.h.editor.selection = { active: moved, start: moved, end: moved };
        f.h.changes.fire({
          document: f.h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledTimes(2));
        writeFileSync(f.related.fsPath, "export const b = 'disk-new-and-different-size';");
        resolve({ status: "pass", introduced: [] });
        await vi.advanceTimersByTimeAsync(0);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
        expect(
          f.h.inlineProvider.provideInlineCompletionItems(
            f.h.document,
            moved,
            {},
            { isCancellationRequested: false },
          ),
        ).toEqual([]);
      } finally {
        session.dispose();
        comparison.mockRestore();
        vi.unstubAllGlobals();
        f.cleanup();
        vi.useRealTimers();
      }
    });

    it("suppresses an immediate FIM remainder when typing introduces diagnostics", async () => {
      vi.useFakeTimers();
      const { h, offset, started, finish, session } = delayedCompletionFixture();
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      const moved = { line: 0, character: offset + 1 };
      try {
        const work = session.trigger("manual");
        await started;
        finish();
        await work;

        comparison.mockResolvedValueOnce({ status: "introduced", introduced: [] });
        h.document.text += "a";
        h.document.version++;
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledTimes(2));
        await Promise.resolve();
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            moved,
            {},
            { isCancellationRequested: false },
          ),
        ).toEqual([]);
      } finally {
        session.dispose();
        comparison.mockRestore();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("discards a deferred FIM remainder after configuration invalidates validation", async () => {
      vi.useFakeTimers();
      const { h, offset, started, finish, session } = delayedCompletionFixture();
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      let resolve!: (
        result: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
      ) => void;
      const pending = new Promise<
        Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
      >((done) => {
        resolve = done;
      });
      const moved = { line: 0, character: offset + 1 };
      try {
        const work = session.trigger("manual");
        await started;
        finish();
        await work;

        comparison.mockReturnValueOnce(pending);
        h.document.text += "a";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledTimes(2));

        h.configuration.fire({ affectsConfiguration: () => true });
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 1,
          },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        resolve({ status: "pass", introduced: [] });
        await vi.advanceTimersByTimeAsync(0);
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            moved,
            {},
            { isCancellationRequested: false },
          ),
        ).toEqual([]);
      } finally {
        session.dispose();
        comparison.mockRestore();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("suppresses a deferred FIM remainder when validation introduces diagnostics", async () => {
      vi.useFakeTimers();
      const { h, offset, started, finish, session } = delayedCompletionFixture();
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      let resolve!: (
        result: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
      ) => void;
      const pending = new Promise<
        Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
      >((done) => {
        resolve = done;
      });
      const moved = { line: 0, character: offset + 1 };
      try {
        const work = session.trigger("manual");
        await started;
        finish();
        await work;

        comparison.mockReturnValueOnce(pending);
        h.document.text += "a";
        h.document.version++;
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledTimes(2));
        resolve({ status: "introduced", introduced: [] });
        await vi.advanceTimersByTimeAsync(0);
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            moved,
            {},
            { isCancellationRequested: false },
          ),
        ).toEqual([]);
      } finally {
        session.dispose();
        comparison.mockRestore();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("keeps an immediate FIM remainder when syntax validation rejects", async () => {
      vi.useFakeTimers();
      const { h, offset, started, finish, session } = delayedCompletionFixture();
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      const moved = { line: 0, character: offset + 1 };
      const provide = () =>
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          moved,
          {},
          { isCancellationRequested: false },
        );
      try {
        const work = session.trigger("manual");
        await started;
        finish();
        await work;

        comparison.mockRejectedValueOnce(new Error("parser unavailable"));
        h.document.text += "a";
        h.document.version++;
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        await vi.waitFor(() => expect(provide()).toHaveLength(1));
        expect(provide()[0].insertText).toBe("+b;");
      } finally {
        session.dispose();
        comparison.mockRestore();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("does not retain a validating FIM remainder after the cursor moves", async () => {
      vi.useFakeTimers();
      const { h, offset, started, finish, session } = delayedCompletionFixture();
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      let resolve!: (
        result: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
      ) => void;
      const pending = new Promise<
        Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
      >((done) => {
        resolve = done;
      });
      const moved = { line: 0, character: offset + 1 };
      const provide = () =>
        h.inlineProvider.provideInlineCompletionItems(
          h.document,
          moved,
          {},
          { isCancellationRequested: false },
        );
      try {
        const work = session.trigger("manual");
        await started;
        finish();
        await work;

        comparison.mockReturnValueOnce(pending);
        h.document.text += "a";
        h.document.version++;
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.changes.fire({
          document: h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledTimes(2));

        const earlier = { line: 0, character: offset };
        h.editor.selection = { active: earlier, start: earlier, end: earlier };
        vi.mocked(h.api.languages.getDiagnostics).mockReturnValue([
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 1,
          },
        ] as VSCode.Diagnostic[]);
        h.diagnosticsChanged.fire({ uris: [h.document.uri] });
        resolve({ status: "pass", introduced: [] });
        await Promise.resolve();
        expect(provide()).toEqual([]);
      } finally {
        session.dispose();
        comparison.mockRestore();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("retries when closed context changes during remainder publication", async () => {
      vi.useFakeTimers();
      const f = recentFixture();
      f.docs.splice(f.docs.indexOf(f.openRelated), 1);
      f.state.set("openaiNextEdit.recentFiles", [f.related.toString()]);
      f.h.document.text = 'import { b } from "./b";\nconst value = ';
      const offset = f.h.document.text.length;
      const initial = { line: 1, character: 14 };
      const moved = { line: 1, character: 15 };
      f.h.editor.selection = { active: initial, start: initial, end: initial };
      const completion = new Response(
        JSON.stringify({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "const value = a+b;" }],
            },
          ],
        }),
      );
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(completion)
        .mockResolvedValue(new Response(JSON.stringify({ status: "completed", output: [] })));
      vi.stubGlobal("fetch", fetch);
      const comparison = vi.spyOn(syntaxGate, "compareReplacementDiagnostics");
      let resolve!: (
        result: Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>,
      ) => void;
      const pending = new Promise<
        Awaited<ReturnType<typeof syntaxGate.compareReplacementDiagnostics>>
      >((done) => {
        resolve = done;
      });
      const path = realpathSync(f.related.fsPath);
      const originalStat = fs.statSync;
      let armed = false;
      let changed = false;
      let checks = 0;
      const stat = vi.spyOn(fs, "statSync").mockImplementation(((
        file: fs.PathLike,
        options?: fs.StatOptions,
      ) => {
        const result = Reflect.apply(originalStat, fs, [file, options]);
        if (armed && String(file) === path) {
          checks++;
          if (!changed) {
            changed = true;
            writeFileSync(f.related.fsPath, "export const b = 'changed-between-checks';");
          }
        }
        return result;
      }) as typeof fs.statSync);
      syncBuiltinESMExports();
      const session = createExtensionSession(f.h.api, f.h.context);
      try {
        await session.trigger("manual");
        expect(fetch).toHaveBeenCalledOnce();
        comparison.mockReturnValueOnce(pending);
        f.h.document.text += "a";
        f.h.document.version++;
        f.h.editor.selection = { active: moved, start: moved, end: moved };
        f.h.changes.fire({
          document: f.h.document,
          contentChanges: [{ rangeOffset: offset, rangeLength: 0, text: "a" }],
        });
        await vi.waitFor(() => expect(comparison).toHaveBeenCalledTimes(2));

        armed = true;
        resolve({ status: "pass", introduced: [] });
        await vi.advanceTimersByTimeAsync(0);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
        expect(changed).toBe(true);
        expect(checks).toBeGreaterThanOrEqual(2);
        expect(
          f.h.inlineProvider.provideInlineCompletionItems(
            f.h.document,
            moved,
            {},
            { isCancellationRequested: false },
          ),
        ).toEqual([]);
      } finally {
        session.dispose();
        stat.mockRestore();
        syncBuiltinESMExports();
        comparison.mockRestore();
        vi.unstubAllGlobals();
        f.cleanup();
        vi.useRealTimers();
      }
    });
  });

  describe("selected completion edit equivalence", () => {
    it.each([
      {
        name: "suffix range",
        text: "fooTail",
        start: 3,
        end: 7,
        selectedText: "b",
        itemText: "barTail",
      },
      {
        name: "range spanning both sides of the cursor",
        text: "fooTail",
        start: 0,
        end: 7,
        selectedText: "foo",
        itemText: "foobarTail",
      },
    ])("reconciles a selected completion $name to the same document", async (example) => {
      const h = setup();
      h.document.text = example.text;
      const source = h.document.getText();
      const cursorOffset = 3;
      const cursor = h.document.positionAt(cursorOffset);
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const session = createExtensionSession(h.api, h.context, {
        request: async () => ({ start: cursorOffset, end: cursorOffset, text: "bar" }),
      });
      try {
        await session.trigger("manual");
        const [item] = h.inlineProvider.provideInlineCompletionItems(
          h.document,
          cursor,
          {
            selectedCompletionInfo: {
              range: {
                start: h.document.positionAt(example.start),
                end: h.document.positionAt(example.end),
              },
              text: example.selectedText,
            },
          },
          { isCancellationRequested: false },
        );
        expect(item.insertText).toBe(example.itemText);
        const start = h.document.offsetAt(item.range.start);
        const end = h.document.offsetAt(item.range.end);
        expect(source.slice(0, start) + item.insertText + source.slice(end)).toBe("foobarTail");
        await h.commands.get("openaiNextEdit.acceptSuggestion")!();
        expect(h.document.text).toBe("foobarTail");
      } finally {
        session.dispose();
      }
    });
  });

  describe("session streamed destructive fallback coverage", () => {
    it.each(["stream callback", "terminal result"] as const)(
      "uses cursor fallback after destructive suppression from the %s",
      async (source) => {
        const h = setup();
        h.document.text = "alpha beta";
        h.document.version++;
        const cursor = { line: 0, character: 5 };
        h.editor.selection = { active: cursor, start: cursor, end: cursor };
        const destructive = { status: "suppressed", reason: "destructive" } as const;
        const generate = vi
          .spyOn(edits, "generateNextEdits")
          .mockImplementation((_request, _provider, _onEdit, _signal, onInvalid) => {
            if (source === "stream callback") onInvalid?.(destructive);
            return Promise.resolve(destructive);
          });
        const fallback = vi
          .spyOn(completion, "requestCompletionResult")
          .mockResolvedValue({ status: "edit", edit: { offset: 5, text: "!" } });
        const comparison = vi
          .spyOn(syntaxGate, "compareReplacementDiagnostics")
          .mockResolvedValue({ status: "pass", introduced: [] });
        const session = createExtensionSession(h.api, h.context);
        try {
          await bounded(session.trigger("manual"));
          expect(generate).toHaveBeenCalledOnce();
          expect(fallback).toHaveBeenCalledOnce();
          expect(
            h.inlineProvider.provideInlineCompletionItems(
              h.document,
              h.editor.selection.active,
              {},
              { isCancellationRequested: false },
            ),
          ).toHaveLength(1);
          expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
          expect(h.document.text).toBe("alpha! beta");
        } finally {
          generate.mockRestore();
          fallback.mockRestore();
          comparison.mockRestore();
          session.dispose();
        }
      },
    );

    it("resolves when the cursor fallback rejects after streamed suppression", async () => {
      const h = setup();
      h.document.text = "alpha beta";
      const cursor = { line: 0, character: 5 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const destructive = { status: "suppressed", reason: "destructive" } as const;
      const generate = vi
        .spyOn(edits, "generateNextEdits")
        .mockImplementation((_request, _provider, _onEdit, _signal, onInvalid) => {
          onInvalid?.(destructive);
          return Promise.resolve(destructive);
        });
      const fallback = vi
        .spyOn(completion, "requestCompletionResult")
        .mockRejectedValue(new Error("cursor fallback failed"));
      const session = createExtensionSession(h.api, h.context);
      try {
        await bounded(session.trigger("manual"));
        expect(generate).toHaveBeenCalledOnce();
        expect(fallback).toHaveBeenCalledOnce();
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            cursor,
            {},
            { isCancellationRequested: false },
          ),
        ).toEqual([]);
      } finally {
        generate.mockRestore();
        fallback.mockRestore();
        session.dispose();
      }
    });
  });

  describe("session foreground cursor-edit coverage", () => {
    const providerStatuses = [
      "authentication",
      "rate_limited",
      "timeout",
      "cancelled",
      "refused",
      "malformed",
      "incomplete",
      "busy",
      "api_error",
      "transport_error",
    ] as const;
    it.each([
      ["cursor edit", { status: "edit", edit: { start: 5, end: 5, text: "!" } }],
      ["suppressed result", { status: "suppressed" }],
      ["invalid result", { status: "invalid" }],
      ["no edit", { status: "no_edit" }],
      ...providerStatuses.map(
        (providerStatus) =>
          [`provider ${providerStatus}`, { status: "provider_failure", providerStatus }] as const,
      ),
      ["destructive suppression", { status: "suppressed", reason: "destructive", fallback: true }],
    ] as const)("handles a foreground %s", async (_name, outcome) => {
      const h = setup();
      h.document.text = "alpha beta";
      h.document.version++;
      const cursor = { line: 0, character: 5 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      const fallback = vi
        .spyOn(completion, "requestCompletionResult")
        .mockResolvedValue({ status: "edit", edit: { offset: 5, text: "!" } });
      const compare = vi
        .spyOn(syntaxGate, "compareReplacementDiagnostics")
        .mockResolvedValue({ status: "pass", introduced: [] });
      const generate = vi.spyOn(edits, "generateCursorEdit").mockImplementation(async (request) => {
        if (outcome.status === "edit")
          return {
            status: "edit",
            edit: {
              uri: request.snapshot.uri,
              version: request.snapshot.version,
              start: outcome.edit.start,
              end: outcome.edit.end,
              text: outcome.edit.text,
              expectedText: "",
            },
          };
        return outcome as Awaited<ReturnType<typeof edits.generateCursorEdit>>;
      });
      const session = createExtensionSession(h.api, h.context);
      try {
        await bounded(session.trigger("automatic"));
        expect(generate).toHaveBeenCalledOnce();
        expect(fallback).toHaveBeenCalledTimes("fallback" in outcome ? 1 : 0);
        if (outcome.status === "provider_failure" && outcome.providerStatus !== "cancelled")
          expect(h.appendOutputLine).toHaveBeenCalledWith(
            `Request failed: ${outcome.providerStatus}`,
          );
        else
          expect(h.appendOutputLine).not.toHaveBeenCalledWith(
            expect.stringMatching(/^Request failed:/),
          );
        const items = h.inlineProvider.provideInlineCompletionItems(
          h.document,
          cursor,
          {},
          { isCancellationRequested: false },
        );
        const shouldPresent = outcome.status === "edit" || "fallback" in outcome;
        expect(items).toHaveLength(shouldPresent ? 1 : 0);
        if (shouldPresent) {
          expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
          expect(h.document.text).toBe("alpha! beta");
        }
      } finally {
        generate.mockRestore();
        fallback.mockRestore();
        compare.mockRestore();
        session.dispose();
      }
    });

    it("reports cancellation when a suppressed cursor request is aborted", async () => {
      const h = setup();
      h.document.text = "alpha beta";
      const cursor = { line: 0, character: 5 };
      h.editor.selection = { active: cursor, start: cursor, end: cursor };
      let entered!: () => void;
      let finish!: (result: Awaited<ReturnType<typeof edits.generateCursorEdit>>) => void;
      let requestSignal!: AbortSignal;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const events: SessionObservation[] = [];
      const generate = vi
        .spyOn(edits, "generateCursorEdit")
        .mockImplementation((_request, _language, _provider, signal) => {
          requestSignal = signal!;
          entered();
          return new Promise((resolve) => {
            finish = resolve;
          });
        });
      const session = createExtensionSession(h.api, h.context, {
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        const work = session.trigger("automatic");
        await bounded(started);
        const moved = { line: 0, character: 0 };
        h.editor.selection = { active: moved, start: moved, end: moved };
        h.selection.fire({ textEditor: h.editor });
        expect(requestSignal.aborted).toBe(true);
        finish({ status: "suppressed" });
        await bounded(work);
        expect(events).toContainEqual(
          expect.objectContaining({
            stage: "validation",
            scopeKind: "automatic",
            reason: "cancelled",
          }),
        );
      } finally {
        generate.mockRestore();
        session.dispose();
      }
    });
  });

  describe("session cursor speculation diagnostic coverage", () => {
    async function beginCursorSpeculation() {
      const h = setup();
      h.document.text = "a\nnext";
      const origin = { line: 0, character: 1 };
      h.editor.selection = { active: origin, start: origin, end: origin };
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const events: any[] = [];
      const sequence = vi
        .spyOn(edits, "generateNextEdits")
        .mockImplementation(async (request, _provider, onEdit) => {
          const edit = {
            uri: request.snapshot.uri,
            version: request.snapshot.version,
            start: 1,
            end: 1,
            expectedText: "",
            text: "!",
          };
          onEdit(edit);
          return { status: "completed", edits: [edit] };
        });
      const generate = vi.spyOn(edits, "generateCursorEdit").mockImplementation(async (request) => {
        entered();
        return {
          status: "edit",
          edit: {
            uri: request.snapshot.uri,
            version: request.snapshot.version,
            start: request.snapshot.cursor,
            end: request.snapshot.cursor,
            expectedText: "",
            text: "x",
          },
        };
      });
      const comparison = vi
        .spyOn(syntaxGate, "compareReplacementDiagnostics")
        .mockResolvedValue({ status: "pass", introduced: [] });
      const history = vi.spyOn(HistoryTracker.prototype, "getRecords").mockReturnValue([]);
      const session = createExtensionSession(h.api, h.context, {
        observeDiagnostic: (event) => {
          events.push(event);
        },
      });
      try {
        await session.trigger("manual");
        expect(await h.commands.get("openaiNextEdit.acceptSuggestion")!()).toBe(true);
        await bounded(started);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const target = h.document.positionAt(h.document.text.indexOf("\n") + 1);
        return { h, session, sequence, generate, comparison, history, events, target };
      } catch (error) {
        sequence.mockRestore();
        generate.mockRestore();
        comparison.mockRestore();
        history.mockRestore();
        session.dispose();
        throw error;
      }
    }

    it("links a reused cursor speculation to its producer diagnostic", async () => {
      const { h, session, sequence, generate, comparison, history, events, target } =
        await beginCursorSpeculation();
      try {
        h.editor.selection = { active: target, start: target, end: target };
        await session.trigger("automatic");
        const producer = events.find(
          (event) => event.scopeKind === "speculative" && event.stage === "anticipation",
        );
        const lookup = events.findLast(
          (event) => event.scopeKind === "automatic" && event.stage === "anticipation",
        );
        expect(lookup).toMatchObject({ reason: "reused", relatedRequestId: producer.requestId });
        expect(sequence).toHaveBeenCalledOnce();
        expect(generate).toHaveBeenCalledOnce();
        expect(
          h.inlineProvider.provideInlineCompletionItems(
            h.document,
            target,
            {},
            { isCancellationRequested: false },
          ),
        ).toHaveLength(1);
      } finally {
        sequence.mockRestore();
        generate.mockRestore();
        comparison.mockRestore();
        history.mockRestore();
        session.dispose();
      }
    });

    it("does not reuse a speculative cursor edit for a manual request", async () => {
      const { h, session, sequence, generate, comparison, history, events, target } =
        await beginCursorSpeculation();
      try {
        h.editor.selection = { active: target, start: target, end: target };
        await session.trigger("manual");
        const lookup = events.findLast(
          (event) => event.scopeKind === "manual" && event.stage === "anticipation",
        );
        expect(lookup).toMatchObject({ reason: "cache-miss" });
        expect(lookup).not.toHaveProperty("relatedRequestId");
        expect(sequence).toHaveBeenCalledTimes(2);
        expect(generate).toHaveBeenCalledOnce();
      } finally {
        sequence.mockRestore();
        generate.mockRestore();
        comparison.mockRestore();
        history.mockRestore();
        session.dispose();
      }
    });
  });

  describe("anticipated session request coverage", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function createPreparedRequest(selection = "collapsed") {
      const h = setup();
      h.document.text = "old\nnext";
      const origin = { line: 0, character: 3 };
      h.editor.selection = { active: origin, start: origin, end: origin };
      let host: any;
      const actual =
        await vi.importActual<typeof import("../src/anticipation")>("../src/anticipation");
      vi.spyOn(anticipationModule, "createAnticipationCoordinator").mockImplementation((value) => {
        host = value;
        return actual.createAnticipationCoordinator(value);
      });
      const session = createExtensionSession(h.api, h.context);
      try {
        const base = session.snapshot()!;
        const target = {
          ...base,
          cursor: 4,
          selection: selection === "collapsed" ? { start: 4, end: 4 } : { start: 4, end: 5 },
        };
        const controller = new AbortController();
        const prepared = await host.prepare(target, controller.signal);
        if (!prepared) throw new Error("Could not prepare the anticipated request fixture");
        return {
          h,
          session,
          host,
          target,
          request: prepared.request,
          signal: controller.signal,
          controller,
        };
      } catch (error) {
        session.dispose();
        throw error;
      }
    }

    it.each([
      ["fallback edit", { status: "edit", edit: { offset: 4, text: "!" } }, false],
      [
        "provider failure",
        { status: "provider_failure", providerStatus: "transport_error" },
        false,
      ],
      ["cancelled provider", { status: "provider_failure", providerStatus: "cancelled" }, false],
      ["invalid result", { status: "invalid" }, false],
      ["suppressed result", { status: "suppressed" }, false],
      ["empty result", { status: "no_edit" }, false],
      ["aborted suppressed result", { status: "suppressed" }, true],
    ] as const)(
      "handles destructive anticipated edits followed by %s",
      async (_name, outcome, abortDuringFallback) => {
        const { h, session, host, target, request, signal, controller } =
          await createPreparedRequest();
        h.settings.intelliSenseShortlist = false;
        const generate = vi.spyOn(edits, "generateCursorEdit").mockResolvedValue({
          status: "suppressed",
          reason: "destructive",
        });
        const fallback = vi
          .spyOn(completion, "requestCompletionResult")
          .mockImplementation(async () => {
            if (abortDuringFallback) controller.abort();
            return outcome as Awaited<ReturnType<typeof completion.requestCompletionResult>>;
          });
        try {
          const result = await host.request(request, target, signal);
          expect(generate).toHaveBeenCalledOnce();
          expect(fallback).toHaveBeenCalledOnce();
          if (outcome.status === "edit") expect(result).toEqual({ start: 4, end: 4, text: "!" });
          else expect(result).toBeUndefined();
          if (outcome.status === "provider_failure" && outcome.providerStatus === "transport_error")
            expect(h.appendOutputLine).toHaveBeenCalledWith("Request failed: transport_error");
          else
            expect(h.appendOutputLine).not.toHaveBeenCalledWith(
              expect.stringMatching(/^Request failed:/),
            );
          const diagnosticEntries = h.contentProvider
            .provideTextDocumentContent()
            .split("\n")
            .filter(Boolean)
            .map((line: string) => JSON.parse(line));
          const expectedReason = abortDuringFallback
            ? undefined
            : outcome.status === "edit"
              ? "success"
              : outcome.status === "provider_failure"
                ? outcome.providerStatus === "cancelled"
                  ? "cancelled"
                  : "transport-error"
                : outcome.status === "invalid"
                  ? "invalid-response"
                  : outcome.status === "suppressed"
                    ? "suppressed"
                    : "no-edit";
          if (expectedReason)
            expect(diagnosticEntries).toContainEqual(
              expect.objectContaining({ stage: "validation", reason: expectedReason }),
            );
        } finally {
          session.dispose();
        }
      },
    );

    it("retains a generated cursor edit at its cursor", async () => {
      const { session, host, target, request, signal } = await createPreparedRequest();
      const generate = vi.spyOn(edits, "generateCursorEdit").mockImplementation(async (input) => ({
        status: "edit",
        edit: {
          uri: input.snapshot.uri,
          version: input.snapshot.version,
          start: input.snapshot.cursor,
          end: input.snapshot.cursor,
          text: "!",
          expectedText: "",
        },
      }));
      try {
        expect(await host.request(request, target, signal)).toMatchObject({
          start: target.cursor,
          end: target.cursor,
          text: "!",
        });
        expect(generate).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
      }
    });

    it("recognizes a generated edit for a selected range", async () => {
      const { session, host, target, request, signal } = await createPreparedRequest("selected");
      const generate = vi.spyOn(edits, "generateNextEdit").mockResolvedValue({
        status: "edit",
        edit: {
          uri: target.uri,
          version: target.version,
          start: 4,
          end: 5,
          text: "N",
          expectedText: "n",
        },
      });
      try {
        expect(await host.request(request, target, signal)).toEqual({
          start: 4,
          end: 5,
          text: "N",
          expectedText: "n",
          uri: target.uri,
          version: target.version,
        });
        expect(generate).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
      }
    });

    it("logs a WebSocket API error without an HTTP status for safe identifiers", async () => {
      class ApiErrorSocket extends EventTarget {
        static readonly OPEN = 1;
        readyState = 0;

        constructor() {
          super();
          queueMicrotask(() => {
            this.readyState = ApiErrorSocket.OPEN;
            this.dispatchEvent(new Event("open"));
          });
        }

        send() {
          queueMicrotask(() => {
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  type: "error",
                  error: {
                    code: "invalid_request_error",
                    request_id: "req_safe_123",
                    message: "private detail",
                  },
                }),
              }),
            );
          });
        }

        close() {
          this.readyState = 3;
          this.dispatchEvent(new Event("close"));
        }
      }

      vi.stubGlobal("WebSocket", ApiErrorSocket);
      const h = setup();
      h.document.text = "old value";
      h.editor.selection = {
        active: { line: 0, character: 3 },
        start: { line: 0, character: 0 },
        end: { line: 0, character: 3 },
      };
      const session = createExtensionSession(h.api, h.context);
      try {
        await session.trigger("manual");
        const lines = h.appendOutputLine.mock.calls.map(([line]) => line);
        const errorLine = lines.find((line) => line.startsWith("API error "));
        expect(errorLine).toMatch(
          /providerStatus=api_error request=\d+ errorCode=invalid_request_error requestId=req_safe_123/,
        );
        expect(errorLine).not.toContain("httpStatus=");
        expect(lines.join("\n")).not.toContain("private detail");
      } finally {
        session.dispose();
        vi.unstubAllGlobals();
      }
    });
  });
});
