import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type * as VSCode from "vscode";

const api = vi.hoisted(() => {
  const registrations: { dispose: () => void }[] = [];
  const registerInlineCompletionItemProvider = vi.fn();
  const onDidChangeTextDocument = vi.fn();
  class Disposable {
    constructor(private readonly close: () => void) {}
    dispose() {
      this.close();
    }
    static from(...items: { dispose: () => void }[]) {
      let disposed = false;
      return new Disposable(() => {
        if (disposed) return;
        disposed = true;
        items.forEach((item) => item.dispose());
      });
    }
  }
  class Range {
    constructor(
      public start: unknown,
      public end: unknown,
    ) {}
  }
  class InlineCompletionItem {
    constructor(
      public insertText: string,
      public range: unknown,
    ) {}
  }
  const register = () => {
    const item = { dispose: vi.fn() };
    registrations.push(item);
    return item;
  };
  registerInlineCompletionItemProvider.mockImplementation(register);
  onDidChangeTextDocument.mockImplementation(register);
  return {
    registrations,
    languages: { registerInlineCompletionItemProvider },
    workspace: { onDidChangeTextDocument },
    Disposable,
    Range,
    InlineCompletionItem,
  };
});

vi.mock("vscode", () => api);

import { activate, createFoundation, deactivate } from "../src/extension";

afterEach(() => {
  deactivate();
  api.registrations.length = 0;
  api.languages.registerInlineCompletionItemProvider.mockClear();
  api.workspace.onDidChangeTextDocument.mockClear();
});

describe("extension foundation", () => {
  it("forwards editor snapshots and changes and maps a result to a preview", async () => {
    const request = vi.fn().mockResolvedValue({ text: "new", range: { start: 1, end: 3 } });
    const onChange = vi.fn();
    const session = createFoundation(api as unknown as typeof VSCode, request, onChange);
    const provider = api.languages.registerInlineCompletionItemProvider.mock.calls[0][1];
    const listener = api.workspace.onDidChangeTextDocument.mock.calls[0][0];
    const document = {
      uri: { toString: () => "file:///example.ts" },
      languageId: "typescript",
      version: 7,
      getText: () => "a😀b",
      offsetAt: () => 3,
      positionAt: (offset: number) => ({ line: 0, character: offset }),
    };
    const preview = await provider.provideInlineCompletionItems(document, {
      line: 0,
      character: 3,
    });
    expect(request).toHaveBeenCalledExactlyOnceWith({
      uri: "file:///example.ts",
      languageId: "typescript",
      version: 7,
      text: "a😀b",
      cursor: 3,
    });
    expect(preview).toEqual([
      new api.InlineCompletionItem(
        "new",
        new api.Range({ line: 0, character: 1 }, { line: 0, character: 3 }),
      ),
    ]);
    listener({
      document: { ...document, version: 8 },
      contentChanges: [{ rangeOffset: 1, rangeLength: 2, text: "x" }],
    });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      uri: "file:///example.ts",
      version: 8,
      changes: [{ rangeOffset: 1, rangeLength: 2, text: "x" }],
    });
    session.dispose();
    expect(api.registrations.map((item) => vi.mocked(item.dispose).mock.calls.length)).toEqual([
      1, 1,
    ]);
  });

  it("returns no preview when the request has no result", async () => {
    const session = createFoundation(
      api as unknown as typeof VSCode,
      async () => undefined,
      () => {},
    );
    const provider = api.languages.registerInlineCompletionItemProvider.mock.calls[0][1];
    const document = {
      uri: { toString: () => "file:///empty" },
      languageId: "text",
      version: 1,
      getText: () => "",
      offsetAt: () => 0,
    };
    expect(await provider.provideInlineCompletionItems(document, {})).toEqual([]);
    session.dispose();
  });

  it("does not preview captured offsets after the document changes", async () => {
    let resolve!: (result: { text: string; range: { start: number; end: number } }) => void;
    const request = vi.fn(
      () =>
        new Promise<{ text: string; range: { start: number; end: number } }>((done) => {
          resolve = done;
        }),
    );
    const session = createFoundation(api as unknown as typeof VSCode, request, () => {});
    const provider = api.languages.registerInlineCompletionItemProvider.mock.calls[0][1];
    let text = "original";
    const document = {
      uri: { toString: () => "file:///example.ts" },
      languageId: "typescript",
      version: 1,
      getText: () => text,
      offsetAt: () => 0,
      positionAt: (offset: number) => ({ line: 0, character: offset }),
    };
    const pending = provider.provideInlineCompletionItems(document, {});
    expect(request).toHaveBeenCalledExactlyOnceWith({
      uri: "file:///example.ts",
      languageId: "typescript",
      version: 1,
      text: "original",
      cursor: 0,
    });
    text = "changed";
    document.version = 2;
    resolve({ text: "replacement", range: { start: 0, end: 8 } });
    expect(await pending).toEqual([]);
    session.dispose();
  });

  it("disposes registrations on replacement and deactivation, then can activate again", async () => {
    const context = { subscriptions: [] } as unknown as VSCode.ExtensionContext;
    activate(context);
    const provider = api.languages.registerInlineCompletionItemProvider.mock.calls[0][1];
    const document = {
      uri: { toString: () => "file:///example.ts" },
      languageId: "typescript",
      version: 1,
      getText: () => "example",
      offsetAt: () => 0,
    };
    expect(await provider.provideInlineCompletionItems(document, {})).toEqual([]);
    activate(context);
    expect(api.registrations.map((item) => vi.mocked(item.dispose).mock.calls.length)).toEqual([
      1, 1, 0, 0,
    ]);
    deactivate();
    expect(api.registrations.map((item) => vi.mocked(item.dispose).mock.calls.length)).toEqual([
      1, 1, 1, 1,
    ]);
    activate(context);
    expect(api.registrations).toHaveLength(6);
    expect(context.subscriptions).toHaveLength(3);
  });
});
