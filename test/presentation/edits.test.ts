import { describe, expect, it, vi } from "vite-plus/test";
import type * as VSCode from "vscode";
import {
  createForegroundCoordinator,
  type ForegroundEdit,
  type ForegroundSnapshot,
} from "../../src/lifecycle";
import { createVSCodeEditPreview } from "../../src/presentation/edits";

const initial = (): ForegroundSnapshot => ({
  editor: 1,
  uri: "file:///a.ts",
  version: 1,
  text: "first\nold <tag>\nlast",
  languageId: "typescript",
  cursor: 0,
  selection: { start: 0, end: 0 },
  configurationRevision: 1,
  credentialRevision: 1,
  enabled: true,
  focused: true,
  snoozed: false,
  excluded: false,
  readOnly: false,
  supported: true,
  multilineSelection: false,
  snippetActive: false,
  tooLarge: false,
  recentBulkEdit: false,
});

function event<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    event: (listener: (value: T) => void) => {
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
    fire: (value: T) => {
      for (const listener of listeners) listener(value);
    },
    dispose: () => listeners.clear(),
  };
}
class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}
class Range {
  constructor(
    readonly start: Position,
    readonly end: Position,
  ) {}
}
class Selection {
  constructor(
    readonly anchor: Position,
    readonly active: Position,
  ) {}
}
type NativeItem = VSCode.InlineCompletionItem & { isInlineEdit: boolean; showRange: Range };
type NativeProvider = VSCode.InlineCompletionItemProvider & {
  handleEndOfLifetime(
    item: VSCode.InlineCompletionItem,
    reason: { kind: number; supersededBy?: VSCode.InlineCompletionItem },
  ): void;
};

function setup(
  edit: ForegroundEdit = { start: 6, end: 15, text: "new\nline" },
  eol = 1,
  showErrorMessage = vi.fn(),
  registrationError?: unknown,
  initialText = initial().text,
) {
  const original = {
    ...initial(),
    text: eol === 2 ? initialText.replaceAll("\n", "\r\n") : initialText,
  };
  let snapshot: ForegroundSnapshot | undefined = original;
  const selectionEvent = event<{ textEditor: unknown; kind?: number }>();
  const editorEvent = event<void>();
  const documentEvent = event<void>();
  const windowEvent = event<{ focused: boolean }>();
  let docText = original.text;
  let version = 1;
  const document = {
    eol,
    uri: { toString: () => "file:///a.ts" },
    get version() {
      return version;
    },
    getText: () => docText,
    positionAt(offset: number) {
      const lines = docText.slice(0, offset).split("\n");
      return new Position(lines.length - 1, lines.at(-1)?.length ?? 0);
    },
    offsetAt(position: Position) {
      return (
        docText
          .split("\n")
          .slice(0, position.line)
          .reduce((n, line) => n + line.length + 1, 0) + position.character
      );
    },
  };
  let selection: unknown;
  const editor = {
    document,
    revealRange: vi.fn(),
    get selection() {
      return selection;
    },
    set selection(value: unknown) {
      selection = value;
      if (value instanceof Selection && snapshot) {
        const offset = document.offsetAt(value.active);
        snapshot = { ...snapshot, cursor: offset, selection: { start: offset, end: offset } };
        selectionEvent.fire({ textEditor: editor });
      }
    },
  };
  const other = { ...editor };
  let provider!: NativeProvider;
  let command!: (token: unknown) => void;
  const providerDispose = vi.fn();
  const commandDispose = vi.fn();
  const vscode = {
    Range,
    Selection,
    EndOfLine: { LF: 1, CRLF: 2 },
    EventEmitter: class {
      private readonly e = event<void>();
      event = this.e.event;
      fire = this.e.fire;
      dispose = this.e.dispose;
    },
    languages: {
      registerInlineCompletionItemProvider: vi.fn(
        (_selector: unknown, p: NativeProvider, metadata: { displayName: string }) => {
          if (registrationError !== undefined) throw registrationError;
          if (metadata?.displayName !== "OpenAI Next Edit") throw new Error("proposal denied");
          provider = p;
          return { dispose: providerDispose };
        },
      ),
    },
    commands: {
      registerCommand: vi.fn((_id: string, callback: (token: unknown) => void) => {
        command = callback;
        return { dispose: commandDispose };
      }),
      executeCommand: vi.fn(async () => undefined),
    },
    window: {
      showErrorMessage,
      activeTextEditor: editor as typeof editor | undefined,
      state: { focused: true },
      onDidChangeActiveTextEditor: editorEvent.event,
      onDidChangeTextEditorSelection: selectionEvent.event,
      onDidChangeWindowState: windowEvent.event,
    },
    workspace: { onDidChangeTextDocument: documentEvent.event },
  };
  const apply = vi.fn(() => true);
  const onDidAccept = vi.fn();
  let presentedEdit: ForegroundEdit | undefined;
  const host = {
    snapshot: () => snapshot,
    context: async () => "context",
    history: async () => "history",
    intent: async () => "intent",
    request: async () => edit,
    present: (value: ForegroundEdit, s: ForegroundSnapshot) =>
      preview.present(presentedEdit ?? value, s),
    clear: () => preview.clear(),
    reveal: (offset: number) => preview.reveal(offset),
    apply,
  };
  const lifecycle = createForegroundCoordinator(host);
  const preview = createVSCodeEditPreview({
    vscode: vscode as unknown as typeof VSCode,
    selector: { scheme: "file" },
    snapshot: () => snapshot,
    editorForSnapshot: (s) =>
      (s.editor === 1 ? editor : s.editor === 2 ? other : undefined) as unknown as
        | VSCode.TextEditor
        | undefined,
    lifecycle,
    onDidAccept,
  });
  function items(doc = document, cursor = snapshot?.cursor ?? 0, cancelled = false) {
    return provider.provideInlineCompletionItems(
      doc as unknown as VSCode.TextDocument,
      doc.positionAt(cursor) as unknown as VSCode.Position,
      {} as VSCode.InlineCompletionContext,
      { isCancellationRequested: cancelled } as VSCode.CancellationToken,
    ) as NativeItem[];
  }

  function commit(
    item: NativeItem,
    text = original.text.slice(0, edit.start) +
      edit.text.replace(/\r\n|\r|\n/g, eol === 2 ? "\r\n" : "\n") +
      original.text.slice(edit.end),
    nextVersion = 2,
  ) {
    docText = text;
    version = nextVersion;
    snapshot = {
      ...snapshot!,
      text,
      version,
      cursor: edit.start + edit.text.length,
      selection: { start: edit.start + edit.text.length, end: edit.start + edit.text.length },
    };
    documentEvent.fire();
    selectionEvent.fire({ textEditor: editor });
    command(item.command?.arguments?.[0]);
    provider.handleEndOfLifetime(item, { kind: 0 });
  }
  return {
    lifecycle,
    preview,
    items,
    commit,
    editor,
    other,
    document,
    vscode,
    apply,
    onDidAccept,
    setPresentedEdit: (value: ForegroundEdit) => {
      presentedEdit = value;
    },
    selectionEvent,
    editorEvent,
    documentEvent,
    windowEvent,
    providerDispose,
    commandDispose,
    set: (value: ForegroundSnapshot | undefined) => {
      snapshot = value;
    },
    get: () => snapshot!,
    command: (token: unknown) => command(token),
    provider: () => provider,
    setDocument: (text: string, nextVersion: number) => {
      docText = text;
      version = nextVersion;
    },
  };
}

describe("native edit preview", () => {
  it.each([
    [
      new Error(
        "Extension 'costleya.openai-next-edit' CANNOT use API proposal: inlineCompletionsAdditions.",
      ),
      true,
    ],
    [new Error("Provider registration failed"), false],
    ["Provider registration failed", false],
  ])("only shows proposal setup instructions for a proposal denial", (error, shouldNotify) => {
    const notify = vi.fn();
    expect(() => setup(undefined, 1, notify, error)).toThrow(error);
    expect(notify).toHaveBeenCalledTimes(shouldNotify ? 1 : 0);
    if (shouldNotify) {
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('"enable-proposed-api"'));
    }
  });

  it("registers the proposed provider with its required display name", () => {
    const h = setup();
    expect(h.vscode.languages.registerInlineCompletionItemProvider).toHaveBeenCalledWith(
      { scheme: "file" },
      expect.anything(),
      { displayName: "OpenAI Next Edit" },
    );
  });

  it.each([
    ["insertion", { start: 6, end: 6, text: "added\nline" }],
    ["deletion", { start: 5, end: 16, text: "" }],
    ["replacement", { start: 6, end: 15, text: "new\n  line" }],
  ])("provides the complete %s and its exact target", async (_kind, edit) => {
    const h = setup(edit);
    await h.lifecycle.trigger("manual");
    const item = h.items()[0];
    expect(item).toBeDefined();
    expect(item).toMatchObject({
      isInlineEdit: true,
      insertText: edit.text,
      range: new Range(h.document.positionAt(edit.start), h.document.positionAt(edit.end)),
      showRange: new Range(h.document.positionAt(0), h.document.positionAt(edit.end)),
    });
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("navigates a distant target without applying and keeps the preview", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    expect(h.preview.navigate()).toBe(true);
    expect(h.editor.selection).toEqual(new Selection(new Position(1, 0), new Position(1, 0)));
    expect(h.editor.revealRange).toHaveBeenCalledWith(
      new Range(new Position(1, 0), new Position(1, 0)),
    );
    expect(h.items()).toHaveLength(1);
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("preserves a distinct post-acceptance cursor through explicit navigation", async () => {
    const prefix = `first\n${"padding\n".repeat(80)}`;
    const original = `${prefix}old <tag>\nlast`;
    const edit = {
      start: prefix.length,
      end: prefix.length + "old <tag>".length,
      text: "new\n  second line",
      postApplyCursor: 2,
    };
    const h = setup(edit, 1, undefined, undefined, original);
    await h.lifecycle.trigger("manual");
    expect(h.preview.navigate()).toBe(true);
    expect(h.editor.selection).toEqual(new Selection(new Position(81, 0), new Position(81, 0)));
    expect(h.editor.revealRange).toHaveBeenCalledWith(
      new Range(new Position(81, 0), new Position(81, 0)),
    );
    expect(h.document.getText()).toBe(original);
    expect(h.apply).not.toHaveBeenCalled();

    const item = h.items()[0]!;
    expect(item.range).toEqual(new Range(new Position(81, 0), new Position(81, 9)));
    expect(item.insertText).toBe(edit.text);
    h.commit(item);
    expect(h.document.getText()).toBe(`${prefix}new\n  second line\nlast`);
    expect(h.editor.selection).toEqual(new Selection(new Position(0, 2), new Position(0, 2)));
    expect(h.onDidAccept).toHaveBeenCalledExactlyOnceWith(
      edit,
      expect.objectContaining({ cursor: prefix.length }),
      { version: 2 },
    );
    h.command(item.command?.arguments?.[0]);
    expect(h.onDidAccept).toHaveBeenCalledOnce();
    expect(await h.lifecycle.accept()).toBe(false);
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("uses the new cursor when the same replacement is presented during navigation", async () => {
    const edit = { start: 6, end: 15, text: "new\nline", postApplyCursor: 2 };
    const h = setup(edit);
    await h.lifecycle.trigger("manual");
    const first = h.items()[0]!;
    const updated = { ...edit, postApplyCursor: 4 };
    h.setPresentedEdit(updated);
    expect(h.preview.navigate()).toBe(true);
    const second = h.items()[0]!;
    expect(second).not.toBe(first);
    h.commit(second);
    expect(h.editor.selection).toEqual(new Selection(new Position(0, 4), new Position(0, 4)));
    expect(h.onDidAccept).toHaveBeenCalledExactlyOnceWith(updated, expect.anything(), {
      version: 2,
    });
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("preserves the real coordinator when native Tab moves to the target before acceptance", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    const item = h.items()[0]!;
    h.editor.selection = new Selection(new Position(1, 0), new Position(1, 0));
    expect(h.editor.revealRange).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
    h.commit(item);
    expect(h.onDidAccept).toHaveBeenCalledOnce();
    h.command(item.command?.arguments?.[0]);
    expect(h.onDidAccept).toHaveBeenCalledOnce();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("preserves a native jump to the minimized insertion inside an anchored replacement", async () => {
    const h = setup({ start: 6, end: 15, text: "old <tag> plus" });
    await h.lifecycle.trigger("manual");
    const item = h.items()[0]!;
    h.set({ ...h.get(), cursor: 15, selection: { start: 15, end: 15 } });
    h.selectionEvent.fire({ textEditor: h.editor });
    expect(h.editor.revealRange).not.toHaveBeenCalled();
    h.commit(item);
    expect(h.onDidAccept).toHaveBeenCalledOnce();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it.each([1, 2])(
    "preserves a native line-start insertion jump at the previous line end for EOL %s",
    async (eol) => {
      const start = eol === 2 ? 7 : 6;
      const h = setup({ start, end: start, text: "added\n" }, eol);
      h.set({ ...h.get(), cursor: start + 3, selection: { start: start + 3, end: start + 3 } });
      await h.lifecycle.trigger("manual");
      const item = h.items()[0]!;
      expect(item.showRange.start).toEqual(new Position(0, 5));
      expect(item.showRange.end).toEqual(new Position(1, 3));
      h.set({ ...h.get(), cursor: 5, selection: { start: 5, end: 5 } });
      h.selectionEvent.fire({ textEditor: h.editor });
      expect(h.editor.revealRange).not.toHaveBeenCalled();
      h.commit(item);
      expect(h.onDidAccept).toHaveBeenCalledOnce();
    },
  );

  it.each([1, 2, 3])(
    "invalidates an explicit selection inside the edit for selection kind %s",
    async (kind) => {
      const h = setup({ start: 6, end: 15, text: "old <tag> plus" });
      await h.lifecycle.trigger("manual");
      h.set({ ...h.get(), cursor: 15, selection: { start: 15, end: 15 } });
      h.selectionEvent.fire({ textEditor: h.editor, kind });
      expect(h.items()).toEqual([]);
      expect(await h.lifecycle.accept()).toBe(false);
    },
  );

  it("invalidates a native-looking target selection if configuration also changed", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    h.set({ ...h.get(), cursor: 6, selection: { start: 6, end: 6 }, configurationRevision: 2 });
    h.selectionEvent.fire({ textEditor: h.editor });
    expect(h.items()).toEqual([]);
    expect(await h.lifecycle.accept()).toBe(false);
  });

  it.each([
    [1, { start: 6, end: 15, text: "new\r\nline" }, "new\nline"],
    [2, { start: 7, end: 16, text: "new\nline" }, "new\r\nline"],
    [1, { start: 6, end: 15, text: "new <tag>" }, "new <tag>"],
  ] as const)(
    "places the accepted cursor after the complete normalized replacement",
    async (eol, edit, normalized) => {
      const h = setup(edit, eol);
      await h.lifecycle.trigger("manual");
      const item = h.items()[0]!;
      h.commit(item);
      const end = h.document.positionAt(edit.start + normalized.length);
      expect(h.editor.selection).toEqual(new Selection(end, end));
      expect(h.onDidAccept).toHaveBeenCalledWith({ ...edit, text: normalized }, expect.anything(), {
        version: 2,
      });
    },
  );

  it.each([
    [2, "A\nB", 1, 1],
    [2, "A\nB", 2, 3],
    [2, "A\nB", 3, 4],
    [2, "A\nB", 5, 6],
    [1, "A\r\nB", 1, 1],
    [1, "A\r\nB", 3, 2],
    [1, "A\r\nB", 4, 3],
    [1, "A\r\nB", 6, 5],
  ])(
    "maps an explicit replacement cursor across normalized EOL %s (offset %s)",
    async (eol, text, sourceOffset, normalizedOffset) => {
      const start = eol === 2 ? 7 : 6;
      const edit = { start, end: start + 9, text, postApplyCursor: start + sourceOffset };
      const h = setup(edit, eol);
      await h.lifecycle.trigger("manual");
      h.commit(h.items()[0]!);
      const cursor = start + normalizedOffset;
      const position = h.document.positionAt(cursor);
      expect(h.editor.selection).toEqual(new Selection(position, position));
      expect(h.onDidAccept).toHaveBeenCalledExactlyOnceWith(
        { ...edit, text: eol === 2 ? "A\r\nB" : "A\nB", postApplyCursor: cursor },
        expect.anything(),
        { version: 2 },
      );
      expect(h.apply).not.toHaveBeenCalled();
    },
  );

  it("does not hide another provider when the preview is cleared or superseded", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    const item = h.items()[0]!;
    h.provider().handleEndOfLifetime(item, { kind: 2, supersededBy: { insertText: "other" } });
    expect(h.vscode.commands.executeCommand).not.toHaveBeenCalledWith(
      "editor.action.inlineSuggest.hide",
    );
    expect(h.items()).toEqual([]);
  });

  it("rejects invalid reveals and handles a failed editor reveal", async () => {
    const h = setup();
    expect(() => h.preview.reveal(0)).toThrow();
    await h.lifecycle.trigger("manual");
    for (const offset of [-1, 0.5, h.get().text.length + 1])
      expect(() => h.preview.reveal(offset)).toThrow();
    h.editor.revealRange.mockImplementationOnce(() => {
      throw new Error("failed");
    });
    expect(h.preview.navigate()).toBe(false);
    expect(h.items()).toEqual([]);
  });

  it("excludes cancelled, stale, wrong-document and wrong-position provider requests", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    expect(h.items(h.document, 0, true)).toEqual([]);
    expect(h.items(h.document, 1)).toEqual([]);
    expect(h.items({ ...h.document }, 0)).toEqual([]);
    h.set({ ...h.get(), version: 2 });
    expect(h.items()).toEqual([]);
  });

  it("keeps the preview when a focus event reports the window still focused", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    h.windowEvent.fire({ focused: true });
    expect(h.items()).toHaveLength(1);
  });

  it.each(["selection", "document", "editor", "focus", "dismiss"] as const)(
    "clears on %s",
    async (kind) => {
      const h = setup();
      await h.lifecycle.trigger("manual");
      const item = h.items()[0]!;
      if (kind === "selection") {
        h.set({ ...h.get(), cursor: 1, selection: { start: 1, end: 1 } });
        h.selectionEvent.fire({ textEditor: h.editor });
      }
      if (kind === "document") {
        h.set({ ...h.get(), version: 2 });
        h.documentEvent.fire();
      }
      if (kind === "editor") {
        h.vscode.window.activeTextEditor = h.other;
        h.editorEvent.fire();
      }
      if (kind === "focus") h.windowEvent.fire({ focused: false });
      if (kind === "dismiss") h.provider().handleEndOfLifetime(item, { kind: 1 });
      expect(h.items()).toEqual([]);
      expect(await h.lifecycle.accept()).toBe(false);
    },
  );

  it("records a native commit once after document and selection events without applying again", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    const item = h.items()[0]!;
    h.commit(item);
    expect(h.onDidAccept).toHaveBeenCalledOnce();
    expect(h.onDidAccept).toHaveBeenCalledWith(
      { start: 6, end: 15, text: "new\nline" },
      expect.objectContaining({ uri: "file:///a.ts", version: 1 }),
      { version: 2 },
    );
    h.command(item.command?.arguments?.[0]);
    expect(h.onDidAccept).toHaveBeenCalledOnce();
    expect(await h.lifecycle.accept()).toBe(false);
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("keeps an accepted item pending until its native command arrives", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    const item = h.items()[0]!;
    h.setDocument("first\nnew\nline\nlast", 2);
    h.documentEvent.fire();
    h.provider().handleEndOfLifetime(item, { kind: 0 });
    expect(h.onDidAccept).not.toHaveBeenCalled();
    h.command(item.command?.arguments?.[0]);
    expect(h.onDidAccept).toHaveBeenCalledOnce();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("ignores an unknown native end-of-life reason", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    const item = h.items()[0]!;
    h.provider().handleEndOfLifetime(item, { kind: 99 });
    expect(h.items()).toEqual([item]);
  });

  it("records the native commit when its command precedes document events", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    const item = h.items()[0]!;
    h.setDocument("first\nnew\nline\nlast", 2);
    h.command(item.command?.arguments?.[0]);
    expect(h.onDidAccept).toHaveBeenCalledOnce();
    expect(h.apply).not.toHaveBeenCalled();
    expect(await h.lifecycle.accept()).toBe(false);
    h.command(item.command?.arguments?.[0]);
    expect(h.onDidAccept).toHaveBeenCalledOnce();
  });

  it.each([1, 2])("discards a pending receipt after end-of-life kind %s", async (kind) => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    const item = h.items()[0]!;
    h.setDocument("first\nnew\nline\nlast", 2);
    h.documentEvent.fire();
    h.provider().handleEndOfLifetime(item, { kind });
    h.command(item.command?.arguments?.[0]);
    expect(h.onDidAccept).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("preserves the current item when an older item is superseded", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    const old = h.items()[0]!;
    h.preview.present({ start: 6, end: 15, text: "different" }, h.get());
    const current = h.items()[0]!;
    expect(current).not.toBe(old);
    h.provider().handleEndOfLifetime(old, { kind: 2, supersededBy: current });
    expect(h.items()).toEqual([current]);
    expect(h.apply).not.toHaveBeenCalled();
  });

  it.each([{ readOnly: true }, { focused: false }, { enabled: false }])(
    "rejects presentation when the current editor is ineligible",
    (change) => {
      const h = setup();
      const snapshot = { ...h.get(), ...change };
      h.set(snapshot);
      expect(() => h.preview.present({ start: 6, end: 15, text: "new" }, snapshot)).toThrow();
      expect(h.items()).toEqual([]);
    },
  );

  it("rejects a forged token even after the document has the expected result", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    h.setDocument("first\nnew\nline\nlast", 2);
    h.command("forged");
    expect(h.onDidAccept).not.toHaveBeenCalled();
  });

  it("rejects a receipt if the document changes again before its command", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    const item = h.items()[0]!;
    h.setDocument("first\nnew\nline\nlast", 2);
    h.documentEvent.fire();
    h.setDocument("first\nnew\nline\nlast", 3);
    h.documentEvent.fire();
    h.command(item.command?.arguments?.[0]);
    expect(h.onDidAccept).not.toHaveBeenCalled();
  });

  it.each(["focus", "editor"] as const)(
    "rejects a pending receipt after losing %s",
    async (kind) => {
      const h = setup();
      await h.lifecycle.trigger("manual");
      const item = h.items()[0]!;
      h.setDocument("first\nnew\nline\nlast", 2);
      h.documentEvent.fire();
      if (kind === "focus") h.windowEvent.fire({ focused: false });
      else {
        h.vscode.window.activeTextEditor = h.other;
        h.editorEvent.fire();
        h.vscode.window.activeTextEditor = h.editor;
      }
      h.command(item.command?.arguments?.[0]);
      expect(h.onDidAccept).not.toHaveBeenCalled();
    },
  );

  it.each(["forged", "wrong text", "old version", "wrong editor"] as const)(
    "rejects %s native receipts",
    async (kind) => {
      const h = setup();
      await h.lifecycle.trigger("manual");
      const item = h.items()[0]!;
      if (kind === "forged") h.command("forged");
      if (kind === "wrong text") h.commit(item, "unexpected");
      if (kind === "old version") h.commit(item, "first\nnew\nline\nlast", 1);
      if (kind === "wrong editor") {
        h.vscode.window.activeTextEditor = h.other;
        h.commit(item);
      }
      expect(h.onDidAccept).not.toHaveBeenCalled();
      expect(h.apply).not.toHaveBeenCalled();
    },
  );

  it("disposes registration and makes the provider inert", async () => {
    const h = setup();
    await h.lifecycle.trigger("manual");
    h.preview.dispose();
    expect(h.items()).toEqual([]);
    expect(h.providerDispose).toHaveBeenCalledOnce();
    expect(h.commandDispose).toHaveBeenCalledOnce();
    expect(h.preview.navigate()).toBe(false);
    expect(() => h.preview.present({ start: 0, end: 0, text: "x" }, h.get())).toThrow();
    h.preview.dispose();
    expect(h.providerDispose).toHaveBeenCalledOnce();
  });
});
