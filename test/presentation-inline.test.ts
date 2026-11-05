import { describe, expect, it, vi } from "vite-plus/test";
import { createAcceptanceController } from "../src/acceptance";
import type { ForegroundSnapshot } from "../src/lifecycle/index";
import { registerInlinePresentation } from "../src/presentation/inline/index";
import { reuseCompletion, type CompletedInsertion } from "../src/reuse";
import type { SelectedCompletion } from "../src/presentation/intellisense";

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

function setup(nativeCommit?: {
  command: string;
  prepare(
    candidate: CompletedInsertion,
  ): ((isCurrent: () => boolean) => string | undefined) | undefined;
}) {
  const document = {
    uri: { toString: () => "file:///a.ts" },
    version: 1,
    offsetAt: (position: number) => position,
    positionAt: (offset: number) => offset,
  };
  let editor: { document: typeof document; id: number } | undefined = { document, id: 1 };
  let provider!: (
    requestedDocument: typeof document,
    position: number,
    token: { isCancellationRequested: boolean },
    selected?: SelectedCompletion,
  ) => { insertText: string; range: { start: number; end: number } }[];
  const unregister = vi.fn();
  const host = {
    ...(nativeCommit ? { nativeCommit } : {}),
    activeEditor: () => editor,
    register: (fn: typeof provider) => {
      provider = fn;
      return { dispose: unregister };
    },
    range: (start: number, end: number) => ({ start, end }),
    show: vi.fn(),
    hide: vi.fn(),
  };
  const presentation = registerInlinePresentation(host);
  const request = (
    doc = document,
    position = 6,
    cancelled = false,
    selected?: SelectedCompletion,
  ) => provider(doc, position, { isCancellationRequested: cancelled }, selected);
  return {
    document,
    host,
    presentation,
    request,
    requestWithToken: (
      token: { isCancellationRequested: boolean },
      selected?: SelectedCompletion,
    ) => provider(document, 6, token, selected),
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

  it("reconciles each selected completion and restores the canonical insertion when closed", () => {
    const { presentation, request } = setup();
    const current = {
      ...snapshot(),
      text: "const fo; tail",
      cursor: 8,
      selection: { start: 8, end: 8 },
    };
    presentation.present({ start: 8, end: 8, text: "obar\n  done" }, current);
    const first = request(undefined, 8, false, { range: { start: 6, end: 8 }, text: "foo" });
    expect(first).toEqual([{ insertText: "foobar\n  done", range: { start: 6, end: 8 } }]);
    const apply = (item: (typeof first)[number]) =>
      current.text.slice(0, item.range.start) +
      item.insertText +
      current.text.slice(item.range.end);
    expect(apply(first[0]!)).toBe("const foobar\n  done; tail");
    const second = request(undefined, 8, false, { range: { start: 7, end: 8 }, text: "oo" });
    expect(second).toEqual([{ insertText: "oobar\n  done", range: { start: 7, end: 8 } }]);
    expect(apply(second[0]!)).toBe("const foobar\n  done; tail");
    expect(request(undefined, 8, false, { range: { start: 6, end: 8 }, text: "fuzz" })).toEqual([]);
    const closed = request(undefined, 8);
    expect(closed).toEqual([{ insertText: "obar\n  done", range: { start: 8, end: 8 } }]);
    expect(apply(closed[0]!)).toBe("const foobar\n  done; tail");
  });

  it("uses the widget range end beyond the cursor and preserves the suffix", () => {
    const { presentation, request } = setup();
    const current = { ...snapshot(), text: "foar;", cursor: 2, selection: { start: 2, end: 2 } };
    presentation.present({ start: 2, end: 2, text: "ob" }, current);
    const items = request(undefined, 2, false, { range: { start: 0, end: 4 }, text: "foob" });
    expect(items).toEqual([{ insertText: "foobar", range: { start: 0, end: 4 } }]);
    const item = items[0]!;
    expect(
      current.text.slice(0, item.range.start) +
        item.insertText +
        current.text.slice(item.range.end),
    ).toBe("foobar;");
  });

  it("advertises the canonical cursor target when the widget range extends past it", () => {
    const prepare = vi.fn((_candidate: CompletedInsertion) => () => "opaque-token");
    const { presentation, request } = setup({ command: "extension.acknowledge", prepare });
    const current = { ...snapshot(), text: "foar;", cursor: 2, selection: { start: 2, end: 2 } };
    presentation.present({ start: 2, end: 2, text: "ob" }, current);

    expect(request(undefined, 2, false, { range: { start: 0, end: 4 }, text: "foob" })).toEqual([
      {
        insertText: "foobar",
        range: { start: 0, end: 4 },
        command: {
          title: "Acknowledge Inline Completion",
          command: "extension.acknowledge",
          arguments: ["opaque-token"],
        },
      },
    ]);
    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledWith({
      snapshot: current,
      edit: { start: 0, end: 4, text: "foobar", postApplyCursor: 4 },
    });
  });

  it("reconciles a typed-through remainder with a selected completion", () => {
    const { presentation, request, document } = setup();
    const original = {
      ...snapshot(),
      text: "; tail",
      cursor: 0,
      selection: { start: 0, end: 0 },
    };
    const next = {
      ...original,
      version: 2,
      text: "fo; tail",
      cursor: 2,
      selection: { start: 2, end: 2 },
    };
    const reused = reuseCompletion(
      { snapshot: original, edit: { start: 0, end: 0, text: "foobar" } },
      next,
      [{ start: 0, end: 0, text: "fo" }],
    );
    expect(reused?.kind).toBe("remainder");
    if (reused?.kind !== "remainder") throw new Error("missing remainder");
    document.version = 2;
    presentation.present(reused.candidate.edit, reused.candidate.snapshot);
    const items = request(document, 2, false, { range: { start: 0, end: 2 }, text: "foo" });
    expect(items).toEqual([{ insertText: "foobar", range: { start: 0, end: 2 } }]);
    const item = items[0]!;
    expect(
      next.text.slice(0, item.range.start) + item.insertText + next.text.slice(item.range.end),
    ).toBe("foobar; tail");
  });

  it("advertises the exact reconciled candidate and returns only the opaque token in the command", () => {
    const prepare = vi.fn((_candidate: CompletedInsertion) => () => "opaque-token");
    const { presentation, request } = setup({ command: "extension.acknowledge", prepare });
    const current = {
      ...snapshot(),
      text: "const fo; tail",
      cursor: 8,
      selection: { start: 8, end: 8 },
    };
    presentation.present({ start: 8, end: 8, text: "obar" }, current);
    expect(prepare).not.toHaveBeenCalled();
    const items = request(undefined, 8, false, { range: { start: 6, end: 8 }, text: "foo" });
    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledWith({
      snapshot: current,
      edit: { start: 6, end: 8, text: "foobar" },
    });
    expect(prepare.mock.calls[0]![0].snapshot).toBe(current);
    expect(items).toEqual([
      {
        insertText: "foobar",
        range: { start: 6, end: 8 },
        command: {
          title: "Acknowledge Inline Completion",
          command: "extension.acknowledge",
          arguments: ["opaque-token"],
        },
      },
    ]);
  });

  it("does not advertise rejected requests and recovers after token refusal", () => {
    let available = false;
    const prepare = vi.fn(
      (_candidate: CompletedInsertion) => () => (available ? "recovered-token" : undefined),
    );
    const { presentation, request, document } = setup({
      command: "extension.acknowledge",
      prepare,
    });
    presentation.present(insertion, snapshot());
    expect(request(document, 7)).toEqual([]);
    expect(request(document, 6, true)).toEqual([]);
    expect(
      request(document, 6, false, { range: { start: 0, end: 6 }, text: "incompatible" }),
    ).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    expect(request()).toEqual([]);
    expect(prepare).toHaveBeenCalledOnce();
    available = true;
    expect(request()).toEqual([
      {
        insertText: insertion.text,
        range: { start: 6, end: 6 },
        command: {
          title: "Acknowledge Inline Completion",
          command: "extension.acknowledge",
          arguments: ["recovered-token"],
        },
      },
    ]);
    expect(prepare).toHaveBeenCalledTimes(2);
    presentation.clear();
    expect(request()).toEqual([]);
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it("suppresses native items while an explicit acceptance is pending and recovers after refusal", async () => {
    const current = snapshot();
    let settle!: (result: false) => void;
    const pending = new Promise<false>((resolve) => {
      settle = resolve;
    });
    const controller = createAcceptanceController({
      snapshot: () => current,
      accept: () => pending,
      invalidate: vi.fn(),
      cancelSpeculative: vi.fn(),
      publishQueued: () => false,
      outcome: vi.fn(),
    });
    const { presentation, request } = setup({
      command: "extension.acknowledge",
      prepare:
        ({ edit, snapshot: before }) =>
        (isCurrent) =>
          controller.observePreview(edit, before, isCurrent),
    });
    presentation.present(insertion, current);
    expect(request()).toHaveLength(1);
    const accepting = controller.accept();
    expect(request()).toEqual([]);
    settle(false);
    expect(await accepting).toBe(false);
    expect(request()).toEqual([
      {
        insertText: insertion.text,
        range: { start: 6, end: 6 },
        command: {
          title: "Acknowledge Inline Completion",
          command: "extension.acknowledge",
          arguments: [expect.any(String)],
        },
      },
    ]);
  });

  it("keeps the prior native token when a different widget request is cancelled during snapshot", () => {
    const before = snapshot();
    let current = before;
    let cancelDuringSnapshot = false;
    const requestToken = { isCancellationRequested: false };
    const outcome = vi.fn();
    const controller = createAcceptanceController({
      snapshot: () => {
        if (cancelDuringSnapshot) requestToken.isCancellationRequested = true;
        return current;
      },
      accept: vi.fn(() => false as const),
      invalidate: vi.fn(),
      cancelSpeculative: vi.fn(),
      publishQueued: () => false,
      outcome,
    });
    const { presentation, request, requestWithToken } = setup({
      command: "extension.acknowledge",
      prepare:
        ({ edit, snapshot: captured }) =>
        (isCurrent) =>
          controller.observePreview(edit, captured, isCurrent),
    });
    const edit = { start: 6, end: 6, text: "foobar" };
    presentation.present(edit, before);
    const first = request() as unknown as { command: { arguments: [string] } }[];
    expect(first).toHaveLength(1);
    const token = first[0]!.command.arguments[0];

    cancelDuringSnapshot = true;
    expect(
      requestWithToken(requestToken, { range: { start: 0, end: 6 }, text: "beforefoo" }),
    ).toEqual([]);
    expect(requestToken.isCancellationRequested).toBe(true);

    current = {
      ...before,
      version: 2,
      text: "beforefoobarafter",
      cursor: 12,
      selection: { start: 12, end: 12 },
    };
    const event = { before, after: current, edit };
    expect(controller.acknowledgeNative(token, event)).toBe(true);
    expect(controller.acknowledgeNative(token, event)).toBe(false);
    expect(outcome).toHaveBeenCalledOnce();
  });

  it("returns no item if preparation synchronously clears the preview", () => {
    let clear = () => {};
    const commit = vi.fn(() => "token");
    const prepare = vi.fn((_candidate: CompletedInsertion) => {
      clear();
      return commit;
    });
    const { presentation, request } = setup({ command: "extension.acknowledge", prepare });
    clear = presentation.clear;
    presentation.present(insertion, snapshot());
    expect(request()).toEqual([]);
    expect(prepare).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it("returns no item if preparation synchronously cancels the request", () => {
    const token = { isCancellationRequested: false };
    const commit = vi.fn(() => "token");
    const prepare = vi.fn((_candidate: CompletedInsertion) => {
      token.isCancellationRequested = true;
      return commit;
    });
    const { presentation, requestWithToken, request } = setup({
      command: "extension.acknowledge",
      prepare,
    });
    presentation.present(insertion, snapshot());
    expect(requestWithToken(token)).toEqual([]);
    expect(prepare).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    expect(request()).toHaveLength(1);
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
