import { describe, expect, it, vi } from "vite-plus/test";
import type { ForegroundSnapshot } from "../src/lifecycle/index";
import { registerInlinePresentation } from "../src/presentation/inline/index";

const snapshot = (): ForegroundSnapshot => ({
  uri: "file:///a.ts",
  editor: 1,
  version: 1,
  text: "beforeafter",
  languageId: "typescript",
  cursor: 6,
  selection: { start: 6, end: 6 },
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

function setup() {
  const document = {
    uri: { toString: () => "file:///a.ts" },
    version: 1,
    offsetAt: (position: number) => position,
  };
  let editor: { document: typeof document; id: number } | undefined = { document, id: 1 };
  let provider!: (
    requestedDocument: typeof document,
    position: number,
    token: { isCancellationRequested: boolean },
  ) => { insertText: string; range: { start: number; end: number } }[];
  const unregister = vi.fn();
  const host = {
    activeEditor: () => editor,
    register: (fn: typeof provider) => {
      provider = fn;
      return { dispose: unregister };
    },
    range: (position: number) => ({ start: position, end: position }),
    show: vi.fn(),
    hide: vi.fn(),
  };
  const presentation = registerInlinePresentation(host);
  const request = (doc = document, position = 6, cancelled = false) =>
    provider(doc, position, { isCancellationRequested: cancelled });
  return {
    document,
    host,
    presentation,
    request,
    unregister,
    setEditor: (value: typeof editor) => {
      editor = value;
    },
  };
}

const insertion = { start: 6, end: 6, text: "\n\n  generated();\n" };

describe("inline presentation", () => {
  it("offers a multiline insertion at an empty range, preserving the existing suffix", () => {
    const { presentation, request, host } = setup();
    presentation.present(insertion, snapshot());
    expect(host.show).toHaveBeenCalledOnce();
    const items = request();
    expect(items).toEqual([{ insertText: insertion.text, range: { start: 6, end: 6 } }]);
    const item = items[0]!;
    const text = snapshot().text;
    expect(text.slice(0, item.range.start) + item.insertText + text.slice(item.range.end)).toBe(
      "before\n\n  generated();\nafter",
    );
  });

  it("rejects stale, cancelled, and non-active provider requests", () => {
    const { document, presentation, request, setEditor } = setup();
    presentation.present(insertion, snapshot());
    expect(request(document, 7)).toEqual([]);
    expect(request(document, 6, true)).toEqual([]);
    expect(request({ ...document })).toEqual([]);
    setEditor({ document, id: 2 });
    expect(request()).toEqual([]);
    setEditor({ document: { ...document }, id: 1 });
    expect(request()).toEqual([]);
    setEditor(undefined);
    expect(request()).toEqual([]);
    setEditor({ document, id: 1 });
    document.version = 2;
    expect(request()).toEqual([]);
    document.version = 1;
    document.uri.toString = () => "file:///other.ts";
    expect(request()).toEqual([]);
  });

  it.each([
    [{ start: 5, end: 6, text: "x" }, {}],
    [{ start: 6, end: 7, text: "x" }, {}],
    [{ start: 5, end: 5, text: "x" }, {}],
    [{ start: 6, end: 6, text: "" }, {}],
    [insertion, { selection: { start: 5, end: 6 } }],
    [insertion, { selection: { start: 6, end: 7 } }],
    [insertion, { editor: 2 }],
    [insertion, { uri: "file:///other.ts" }],
    [insertion, { version: 2 }],
  ])("clears a prior item for unsupported edit or incompatible snapshot %#", (edit, changes) => {
    const { presentation, request, host } = setup();
    presentation.present(insertion, snapshot());
    presentation.present(edit, { ...snapshot(), ...changes });
    expect(request()).toEqual([]);
    expect(host.hide).toHaveBeenCalledOnce();
    expect(host.hide).toHaveBeenCalledWith(1);
    expect(host.show).toHaveBeenCalledOnce();
  });

  it("clears when there is no active editor and disposes idempotently", () => {
    const { presentation, request, host, setEditor, document, unregister } = setup();
    presentation.present(insertion, snapshot());
    setEditor(undefined);
    presentation.present(insertion, snapshot());
    expect(host.hide).toHaveBeenCalledOnce();
    expect(host.hide).toHaveBeenCalledWith(1);
    setEditor({ document, id: 1 });
    presentation.present(insertion, snapshot());
    presentation.dispose();
    presentation.dispose();
    presentation.clear();
    presentation.present(insertion, snapshot());
    expect(request()).toEqual([]);
    expect(host.hide).toHaveBeenCalledTimes(2);
    expect(host.hide).toHaveBeenNthCalledWith(1, 1);
    expect(host.hide).toHaveBeenNthCalledWith(2, 1);
    expect(host.show).toHaveBeenCalledTimes(2);
    expect(unregister).toHaveBeenCalledOnce();
  });
});
