import { describe, expect, it, vi } from "vite-plus/test";
import { generateNextEdit } from "../../src/edits";
import { HistoryTracker } from "../../src/history";
import type { ContextFile, Diagnostic } from "../../src/context";
import type { PromptPartition } from "../../src/provider-cache";

const uri = "file:///workspace/main.ts";
function fixture(text: string, start = 0, window = text) {
  return {
    snapshot: {
      uri,
      text,
      cursor: start,
      selection: { start, end: start },
      version: 7,
    },
    context: {
      active: { root: 0, path: "main.ts", text: window, start },
      cursor: start,
      selection: { start, end: start },
      diagnostics: [] as Diagnostic[],
      related: [] as ContextFile[],
    },
    history: [],
  };
}
function promptParts(input: string | PromptPartition): PromptPartition {
  if (typeof input === "string") throw new Error("expected partitioned input");
  return input;
}
function promptData(input: string | PromptPartition) {
  const { stablePrefix, liveSuffix } = promptParts(input);
  return { ...JSON.parse(stablePrefix), ...JSON.parse(liveSuffix) };
}
function provider(value: unknown) {
  return {
    request: vi.fn(async (_input: { input: string | PromptPartition }) => ({
      status: "completed" as const,
      text: JSON.stringify(value),
    })),
  };
}

describe("generateNextEdit", () => {
  it.each([
    ["const x = 1;", "1", 0, "2", 10, 11],
    ["hello", "hello", 0, "hello!", 0, 5],
    ["hello!", "!", 0, "", 5, 6],
    ["aaa", "aa", 1, "X", 1, 3],
    ["😀é\r\nold", "old", 0, "new", 5, 8],
    ["", "", 0, "x", 0, 0],
  ])(
    "maps literal anchors to UTF-16 edit ranges",
    async (text, anchor, occurrence, replacement, start, end) => {
      const result = await generateNextEdit(
        fixture(text),
        provider({ kind: "edit", anchor, occurrence, replacement }),
      );
      expect(result).toEqual({
        status: "edit",
        edit: { uri, version: 7, start, end, text: replacement, expectedText: anchor },
      });
    },
  );

  it("normalizes replacement newlines to CRLF", async () => {
    const result = await generateNextEdit(
      fixture("first\r\nlast"),
      provider({ kind: "edit", anchor: "last", occurrence: 0, replacement: "middle\nlast" }),
    );
    expect(result).toEqual({
      status: "edit",
      edit: { uri, version: 7, start: 7, end: 11, expectedText: "last", text: "middle\r\nlast" },
    });
  });

  it("preserves explicit no-edit", async () => {
    expect(await generateNextEdit(fixture("x"), provider({ kind: "no_edit" }))).toEqual({
      status: "no_edit",
    });
  });

  it.each([
    { kind: "edit", anchor: "x", occurrence: -1, replacement: "y" },
    { kind: "edit", anchor: "x", occurrence: 1, replacement: "y" },
    { kind: "edit", anchor: "", occurrence: 0, replacement: "y" },
    { kind: "edit", anchor: "x", occurrence: 0.5, replacement: "y" },
    { kind: "edit", anchor: "x", occurrence: 0, replacement: "\ud800" },
    { kind: "edit", anchor: "\udc00", occurrence: 0, replacement: "y" },
    { kind: "no_edit", extra: true },
    { kind: "edit", anchor: "x", occurrence: 0 },
  ])("rejects malformed or unresolved responses", async (response) => {
    expect(await generateNextEdit(fixture("x"), provider(response))).toMatchObject({
      status: "invalid",
    });
  });

  it("rejects anchors outside the outbound window", async () => {
    expect(
      await generateNextEdit(
        fixture("secret visible", 7, "visible"),
        provider({ kind: "edit", anchor: "secret", occurrence: 0, replacement: "other" }),
      ),
    ).toMatchObject({ status: "invalid" });
  });

  it("suppresses an unchanged edit", async () => {
    expect(
      await generateNextEdit(
        fixture("hello"),
        provider({ kind: "edit", anchor: "hello", occurrence: 0, replacement: "hello" }),
      ),
    ).toMatchObject({ status: "suppressed" });
  });

  it.each([
    ["let x = 1;", "let x  = 1;", "suppressed"],
    ["let x", "letx", "edit"],
    ["const re = /a b/;", "const re = /ab/;", "edit"],
    ["const s = `first\n  second`;", "const s = `first\n second`;", "edit"],
    ['const s = "a b";', 'const s = "ab";', "edit"],
    ["if (x) {\n  work();\n}", "if (x) {\n    work();\n}", "edit"],
  ])("classifies spacing changes by meaning", async (anchor, replacement, status) => {
    expect(
      await generateNextEdit(
        fixture(anchor),
        provider({ kind: "edit", anchor, occurrence: 0, replacement }),
      ),
    ).toMatchObject({ status });
  });

  it("preserves meaningful spacing inside multiline JSX text", async () => {
    const req = fixture("const view = <div>\n  hello  world\n</div>;");
    req.context.active.path = "main.tsx";
    expect(
      await generateNextEdit(
        req,
        provider({
          kind: "edit",
          anchor: req.snapshot.text,
          occurrence: 0,
          replacement: "const view = <div>\n  hello world\n</div>;",
        }),
      ),
    ).toMatchObject({ status: "edit" });
  });

  it("suppresses a retained-anchor blank-line insertion", async () => {
    expect(
      await generateNextEdit(
        fixture("let x = 1;"),
        provider({
          kind: "edit",
          anchor: "let x = 1;",
          occurrence: 0,
          replacement: "let x = 1;\n\n",
        }),
      ),
    ).toEqual({ status: "suppressed" });
  });

  it("preserves meaningful interior spacing in other languages", async () => {
    const req = fixture("printf 'a  b'");
    req.context.active.path = "main.sh";
    expect(
      await generateNextEdit(
        req,
        provider({
          kind: "edit",
          anchor: "printf 'a  b'",
          occurrence: 0,
          replacement: "printf 'a b'",
        }),
      ),
    ).toMatchObject({ status: "edit" });
  });

  it("honors cancellation even when the provider ignores the signal", async () => {
    const controller = new AbortController();
    const service = {
      request: vi.fn(async () => {
        controller.abort();
        return { status: "completed" as const, text: JSON.stringify({ kind: "no_edit" }) };
      }),
    };
    expect(await generateNextEdit(fixture("x"), service, controller.signal)).toEqual({
      status: "provider_failure",
      providerStatus: "cancelled",
    });
  });

  it("honors cancellation before requesting", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      await generateNextEdit(fixture("x"), provider({ kind: "no_edit" }), controller.signal),
    ).toEqual({ status: "provider_failure", providerStatus: "cancelled" });
  });

  it.each([
    "cancelled",
    "busy",
    "timeout",
    "authentication",
    "transport_error",
    "incomplete",
    "malformed",
    "refused",
  ] as const)("reports provider failure %s", async (status) => {
    expect(
      await generateNextEdit(fixture("x"), { request: vi.fn().mockResolvedValue({ status }) }),
    ).toMatchObject({ status: "provider_failure", providerStatus: status });
  });

  it("maps a rejected provider request to transport failure", async () => {
    expect(
      await generateNextEdit(fixture("x"), {
        request: vi.fn().mockRejectedValue(new Error("offline")),
      }),
    ).toMatchObject({ status: "provider_failure", providerStatus: "transport_error" });
  });
});

describe("history and context", () => {
  function chain(before: string, changes: { from: string; to: string; origin?: "assistant" }[]) {
    const tracker = new HistoryTracker();
    tracker.open(uri, before);
    let text = before;
    for (const change of changes) {
      const offset = text.indexOf(change.from);
      if (offset < 0) throw new Error("bad test history");
      text = text.slice(0, offset) + change.to + text.slice(offset + change.from.length);
      tracker.record({
        fileId: uri,
        changes: [{ offset, length: change.from.length, text: change.to }],
        afterText: text,
        origin: change.origin,
      });
    }
    return { ...fixture(text), history: tracker.getRecords() };
  }

  it("keeps snapshot context stable while cursor and history change", async () => {
    const withHistory = chain("const old = 1;", [{ from: "old", to: "current" }]);
    const withoutHistory = fixture(withHistory.snapshot.text);
    withoutHistory.snapshot.cursor = withoutHistory.context.cursor = 4;
    withoutHistory.snapshot.selection = withoutHistory.context.selection = { start: 4, end: 4 };
    const service = provider({ kind: "no_edit" });
    await generateNextEdit(withHistory, service);
    await generateNextEdit(withoutHistory, service);
    const first = promptParts(service.request.mock.calls[0][0].input);
    const second = promptParts(service.request.mock.calls[1][0].input);
    expect(second.stablePrefix).toBe(first.stablePrefix);
    expect(JSON.parse(first.stablePrefix)).toEqual({
      active: withHistory.context.active,
      related: [] as ContextFile[],
    });
    expect(JSON.parse(first.liveSuffix)).toMatchObject({
      task: "next_edit",
      cursor: 0,
      history: [{ changes: [{ removedText: "old", insertedText: "current" }] }],
    });
    expect(JSON.parse(second.liveSuffix)).toMatchObject({
      task: "next_edit",
      cursor: 4,
      history: [],
    });
    expect(service.request).toHaveBeenCalledTimes(2);
  });

  it("sends the direction of a rename across an unrelated intervening change without full snapshots", async () => {
    const req = chain(
      "private-prefix\nfunction oldName() {}\noldName();\nlet n = 1;\nprivate-suffix",
      [
        { from: "oldName", to: "newName" },
        { from: "n = 1", to: "n = 2" },
      ],
    );
    const service = provider({
      kind: "edit",
      anchor: "oldName();",
      occurrence: 0,
      replacement: "newName();",
    });
    const result = await generateNextEdit(req, service);
    expect(result.status).toBe("edit");
    if (result.status !== "edit") throw new Error("expected edit");
    expect(
      req.snapshot.text.slice(0, result.edit.start) +
        result.edit.text +
        req.snapshot.text.slice(result.edit.end),
    ).toBe("private-prefix\nfunction newName() {}\nnewName();\nlet n = 2;\nprivate-suffix");
    const input = promptData(service.request.mock.calls[0][0].input);
    expect(input.history).toMatchObject([
      { kind: "replacement", changes: [{ removedText: "oldName", insertedText: "newName" }] },
      { kind: "replacement", changes: [{ removedText: "n = 1", insertedText: "n = 2" }] },
    ]);
    expect(JSON.stringify(input.history)).not.toContain("private-prefix");
    expect(JSON.stringify(input.history)).not.toContain("private-suffix");
  });

  it("omits out-of-window history and never sends excluded snapshot text", async () => {
    const req = chain("SECRET old\nvisible", [{ from: "old", to: "new" }]);
    const start = req.snapshot.text.indexOf("visible");
    req.snapshot.cursor = start;
    req.snapshot.selection = { start, end: start };
    req.context.active.start = start;
    req.context.active.text = "visible";
    req.context.cursor = start;
    req.context.selection = { start, end: start };
    const service = provider({ kind: "no_edit" });
    expect(await generateNextEdit(req, service)).toEqual({ status: "no_edit" });
    const input = promptData(service.request.mock.calls[0][0].input);
    expect(JSON.stringify(input)).not.toContain("SECRET");
    expect(input.history).toEqual([]);
  });

  it("retains an older in-window rename after an unrelated out-of-window change", async () => {
    const req = chain("function oldName() {}\noldName();\nSECRET 1", [
      { from: "oldName", to: "newName" },
      { from: "SECRET 1", to: "SECRET 2" },
    ]);
    req.context.active.text = req.snapshot.text.slice(0, req.snapshot.text.indexOf("SECRET"));
    const service = provider({ kind: "no_edit" });
    await generateNextEdit(req, service);
    const input = promptData(service.request.mock.calls[0][0].input);
    expect(input.history).toMatchObject([
      { kind: "replacement", changes: [{ removedText: "oldName", insertedText: "newName" }] },
    ]);
    expect(JSON.stringify(input)).not.toContain("SECRET");
  });

  it("retains an older rename when a later change straddles the window edge", async () => {
    const req = chain("function oldName() {}\nabcdef", [
      { from: "oldName", to: "newName" },
      { from: "abcdef", to: "uvwxyz" },
    ]);
    req.context.active.text = req.snapshot.text.slice(0, req.snapshot.text.indexOf("uvw") + 3);
    const service = provider({
      kind: "edit",
      anchor: "function newName() {}",
      occurrence: 0,
      replacement: "function oldName() {}",
    });
    expect(await generateNextEdit(req, service)).toEqual({ status: "suppressed" });
    const input = promptData(service.request.mock.calls[0][0].input);
    expect(input.history).toMatchObject([
      { kind: "replacement", changes: [{ removedText: "oldName", insertedText: "newName" }] },
    ]);
    expect(JSON.stringify(input.history)).not.toContain("abcdef");
    expect(JSON.stringify(input.history)).not.toContain("uvwxyz");
  });

  it("targets the selected duplicate identifier without changing another function", async () => {
    const req = chain(
      "function first(value) { return value; }\nfunction second(value) { return value; }\nconst untouched = 3;",
      [{ from: "second(value)", to: "second(renamed)" }],
    );
    const result = await generateNextEdit(
      req,
      provider({
        kind: "edit",
        anchor: "return value;",
        occurrence: 1,
        replacement: "return renamed;",
      }),
    );
    expect(result.status).toBe("edit");
    if (result.status !== "edit") throw new Error("expected edit");
    expect(
      req.snapshot.text.slice(0, result.edit.start) +
        result.edit.text +
        req.snapshot.text.slice(result.edit.end),
    ).toBe(
      "function first(value) { return value; }\nfunction second(renamed) { return renamed; }\nconst untouched = 3;",
    );
  });

  it.each([true, false])(
    "suppresses a whole-line rename reversal after a shifting edit (visible=%s)",
    async (visible) => {
      const req = chain("const prefix = 1;\nfunction oldName() {}\noldName();", [
        { from: "oldName", to: "newName" },
        { from: "const prefix = 1;", to: "const longerPrefix = 123;" },
      ]);
      if (!visible) {
        const start = req.snapshot.text.indexOf("function");
        req.context.active.start = start;
        req.context.active.text = req.snapshot.text.slice(start);
        req.context.cursor = req.snapshot.cursor = start;
        req.context.selection = req.snapshot.selection = { start, end: start };
      }
      expect(
        await generateNextEdit(
          req,
          provider({
            kind: "edit",
            anchor: "function newName() {}",
            occurrence: 0,
            replacement: "function oldName() {}",
          }),
        ),
      ).toEqual({ status: "suppressed" });
    },
  );

  it("does not suppress the same spelling in a separate scope", async () => {
    const req = chain(
      "function first() { let oldName = 1; }\nfunction second() { let newName = 2; }",
      [{ from: "oldName", to: "newName" }],
    );
    const result = await generateNextEdit(
      req,
      provider({
        kind: "edit",
        anchor: "let newName = 2;",
        occurrence: 0,
        replacement: "let oldName = 2;",
      }),
    );
    expect(result.status).toBe("edit");
  });

  it("does not expose deleted text at the outbound window edge", async () => {
    const req = chain("SECRETvisible", [{ from: "SECRET", to: "" }]);
    const service = provider({ kind: "no_edit" });
    await generateNextEdit(req, service);
    expect(JSON.stringify(service.request.mock.calls[0][0].input)).not.toContain("SECRET");
  });

  it("suppresses a direct reversal of the user's rename", async () => {
    const req = chain("function oldName() {}", [{ from: "oldName", to: "newName" }]);
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: "newName", occurrence: 0, replacement: "oldName" }),
      ),
    ).toEqual({ status: "suppressed" });
  });

  it.each([
    [
      "function oldName(x) {}\noldName(1);",
      "oldName(x)",
      "newName(x)",
      "oldName(1);",
      "newName(1);",
    ],
    [
      "const value = clamp(x, 0, 1);\nreturn x;",
      "clamp(x, 0, 1)",
      "clamp(x, 0, 10)",
      "return x;",
      "return clamp(x, 0, 10);",
    ],
    ["if (ready) {\n  work();\n}", "ready", "isReady", "work();\n}", "work(isReady);\n}"],
  ])(
    "returns one atomic edit after a related change",
    async (before, from, to, anchor, replacement) => {
      const req = chain(before, [{ from, to }]);
      const result = await generateNextEdit(
        req,
        provider({ kind: "edit", anchor, occurrence: 0, replacement }),
      );
      expect(result.status).toBe("edit");
      if (result.status !== "edit") throw new Error("expected edit");
      expect(result.edit.expectedText).toBe(anchor);
      expect(
        req.snapshot.text.slice(0, result.edit.start) +
          result.edit.text +
          req.snapshot.text.slice(result.edit.end),
      ).toBe(req.snapshot.text.replace(anchor, replacement));
    },
  );

  it("updates a distant multiline call after a signature and unrelated change", async () => {
    const oldDeclaration =
      "function fetchData(url: string, timeout: number) {\n  return send(url, timeout);\n}";
    const newDeclaration =
      "function fetchData(url: string, options: { timeout: number }) {\n  return send(url, options.timeout);\n}";
    const anchor = "fetchData(\n  endpoint,\n  5000,\n)";
    const replacement = "fetchData(\n  endpoint,\n  { timeout: 5000 },\n)";
    const req = chain(
      `${oldDeclaration}\n\nconst label = "before";\n\nconst result = ${anchor};\nconsole.log(label, result);`,
      [
        { from: oldDeclaration, to: newDeclaration },
        { from: '"before"', to: '"after"' },
      ],
    );
    const service = provider({ kind: "edit", anchor, occurrence: 0, replacement });
    const start = req.snapshot.text.indexOf(anchor);
    expect(start).toBeGreaterThanOrEqual(0);
    const result = await generateNextEdit(req, service);
    expect(result).toEqual({
      status: "edit",
      edit: {
        uri,
        version: 7,
        start,
        end: start + anchor.length,
        text: replacement,
        expectedText: anchor,
      },
    });
    if (result.status !== "edit") throw new Error("expected edit");
    expect(
      req.snapshot.text.slice(0, result.edit.start) +
        result.edit.text +
        req.snapshot.text.slice(result.edit.end),
    ).toBe(
      'function fetchData(url: string, options: { timeout: number }) {\n  return send(url, options.timeout);\n}\n\nconst label = "after";\n\nconst result = fetchData(\n  endpoint,\n  { timeout: 5000 },\n);\nconsole.log(label, result);',
    );
    const input = promptData(service.request.mock.calls[0][0].input);
    expect(input.active.text).toBe(req.snapshot.text);
    expect(input.history).toMatchObject([
      {
        kind: "replacement",
        changes: [{ removedText: oldDeclaration, insertedText: newDeclaration }],
      },
      { kind: "replacement", changes: [{ removedText: '"before"', insertedText: '"after"' }] },
    ]);
  });

  it("preserves explicit abstention without history", async () => {
    const service = provider({ kind: "no_edit" });
    expect(await generateNextEdit(fixture("const x = 1;"), service)).toEqual({ status: "no_edit" });
    expect(promptData(service.request.mock.calls[0][0].input).history).toEqual([]);
  });

  it.each([
    [
      "already correct",
      "function greet(name: string) { return name; }",
      [{ from: "name: string", to: 'name: string = "world"' }],
    ],
    [
      "already propagated",
      "function oldName() {}\noldName();",
      [
        { from: "oldName() {}", to: "newName() {}" },
        { from: "oldName();", to: "newName();" },
      ],
    ],
    [
      "unrelated",
      "function greet() {}\nconst count = 1;",
      [{ from: "count = 1", to: "count = 2" }],
    ],
    ["assistant", "let x = 1;", [{ from: "1", to: "2", origin: "assistant" as const }]],
  ])("preserves explicit abstention for %s history", async (_label, before, changes) => {
    const req = chain(before, changes);
    const service = provider({ kind: "no_edit" });
    expect(await generateNextEdit(req, service)).toEqual({ status: "no_edit" });
    const history = promptData(service.request.mock.calls[0][0].input).history;
    expect(history).toHaveLength(changes.length);
    for (const [i, change] of changes.entries()) {
      expect(history[i]).toMatchObject({
        kind: ("origin" in change ? change.origin : undefined) ?? "replacement",
        changes: [{ removedText: change.from, insertedText: change.to }],
      });
    }
  });
});

describe("validation and history boundaries", () => {
  it.each([
    (r: ReturnType<typeof fixture>) => {
      r.snapshot.version = -1;
    },
    (r: ReturnType<typeof fixture>) => {
      r.context.active.start = -1;
    },
    (r: ReturnType<typeof fixture>) => {
      r.context.active.text = "wrong";
    },
    (r: ReturnType<typeof fixture>) => {
      r.context.cursor = 1;
    },
    (r: ReturnType<typeof fixture>) => {
      r.snapshot.cursor = 99;
    },
    (r: ReturnType<typeof fixture>) => {
      r.snapshot.selection = r.context.selection = { start: 2, end: 1 };
    },
  ])("rejects inconsistent snapshots before calling the provider", async (mutate) => {
    const req = fixture("abc");
    mutate(req);
    const service = provider({ kind: "no_edit" });
    expect(await generateNextEdit(req, service)).toEqual({ status: "invalid" });
    expect(service.request).not.toHaveBeenCalled();
  });

  it.each(["a\rb", "a\r\nb\nc", "\ud800"])("rejects invalid snapshot text", async (text) => {
    expect(await generateNextEdit(fixture(text), provider({ kind: "no_edit" }))).toEqual({
      status: "invalid",
    });
  });

  it.each([
    ["a\r\nb", "\r", "x"],
    ["😀", "\ud83d", "x"],
    ["abc", "a", "x\r\ny"],
    ["", "", "\r"],
  ])("rejects invalid boundaries and line endings", async (text, anchor, replacement) => {
    expect(
      await generateNextEdit(
        fixture(text),
        provider({ kind: "edit", anchor, occurrence: 0, replacement }),
      ),
    ).toEqual({ status: "invalid" });
  });

  it("rejects an empty anchor with a nonzero occurrence", async () => {
    expect(
      await generateNextEdit(
        fixture(""),
        provider({ kind: "edit", anchor: "", occurrence: 1, replacement: "x" }),
      ),
    ).toEqual({ status: "invalid" });
  });

  it("rejects non-JSON and non-object responses", async () => {
    for (const text of ["{", "null", "[]", '"hello"']) {
      expect(
        await generateNextEdit(fixture("x"), {
          request: vi.fn().mockResolvedValue({ status: "completed", text }),
        }),
      ).toEqual({ status: "invalid" });
    }
  });

  it("reports cancellation when an aborted request rejects", async () => {
    const controller = new AbortController();
    const service = {
      request: vi.fn(async () => {
        controller.abort();
        throw new Error("aborted");
      }),
    };
    expect(await generateNextEdit(fixture("x"), service, controller.signal)).toEqual({
      status: "provider_failure",
      providerStatus: "cancelled",
    });
  });

  it("forwards related files and diagnostic fields", async () => {
    const req = fixture("abc");
    req.context.related.push({
      root: 1,
      path: "other.ts",
      text: "related",
      start: 4,
    });
    req.context.diagnostics.push({ message: "problem", start: 1, end: 2, severity: 2 });
    const service = provider({ kind: "no_edit" });
    await generateNextEdit(req, service);
    expect(promptData(service.request.mock.calls[0][0].input)).toMatchObject({
      related: [{ root: 1, path: "other.ts", text: "related", start: 4 }],
      diagnostics: [{ message: "problem", start: 1, end: 2, severity: 2 }],
    });
  });
});

describe("history integrity", () => {
  it("ignores another file and stops at a discontinuous or malformed record", async () => {
    const valid = {
      fileId: uri,
      beforeText: "old",
      afterText: "new",
      kind: "replacement" as const,
      changes: [{ offset: 0, removedText: "old", insertedText: "new" }],
    };
    for (const history of [
      [{ ...valid, fileId: "file:///other.ts" }],
      [{ ...valid, afterText: "different" }],
      [{ ...valid, changes: [{ ...valid.changes[0], offset: 99 }] }],
    ]) {
      const service = provider({ kind: "no_edit" });
      await generateNextEdit({ ...fixture("new"), history }, service);
      expect(promptData(service.request.mock.calls[0][0].input).history).toEqual([]);
    }
  });

  it("forwards an interior deletion with its direction", async () => {
    const tracker = new HistoryTracker();
    tracker.open(uri, "aSECRETb");
    tracker.record({ fileId: uri, changes: [{ offset: 1, length: 6, text: "" }], afterText: "ab" });
    const service = provider({ kind: "no_edit" });
    await generateNextEdit({ ...fixture("ab"), history: tracker.getRecords() }, service);
    expect(promptData(service.request.mock.calls[0][0].input).history).toMatchObject([
      { changes: [{ offset: 1, removedText: "SECRET", insertedText: "" }] },
    ]);
  });

  it("does not suppress an old rename after that text was overwritten", async () => {
    const tracker = new HistoryTracker();
    tracker.open(uri, "old");
    tracker.record({
      fileId: uri,
      changes: [{ offset: 0, length: 3, text: "new" }],
      afterText: "new",
    });
    tracker.record({
      fileId: uri,
      changes: [{ offset: 0, length: 3, text: "other" }],
      afterText: "other",
    });
    expect(
      await generateNextEdit(
        { ...fixture("other"), history: tracker.getRecords() },
        provider({ kind: "edit", anchor: "other", occurrence: 0, replacement: "old" }),
      ),
    ).toMatchObject({ status: "edit" });
  });

  it.each([
    ["uvwxyzTAIL", 3, "xyz"],
    ["uvwxyz", 2, "wx"],
  ])("excludes a replacement crossing the left or both crop edges", async (text, start, window) => {
    const history = [
      {
        fileId: uri,
        beforeText: text.replace("uvwxyz", "abcdef"),
        afterText: text,
        kind: "replacement" as const,
        changes: [{ offset: 0, removedText: "abcdef", insertedText: "uvwxyz" }],
      },
    ];
    const service = provider({ kind: "no_edit" });
    expect(await generateNextEdit({ ...fixture(text, start, window), history }, service)).toEqual({
      status: "no_edit",
    });
    expect(promptData(service.request.mock.calls[0][0].input).history).toEqual([]);
  });
});

describe("boundary regressions", () => {
  it("rejects a cursor splitting a surrogate pair", async () => {
    const req = fixture("😀");
    req.snapshot.cursor = req.context.cursor = 1;
    req.snapshot.selection = req.context.selection = { start: 1, end: 1 };
    expect(await generateNextEdit(req, provider({ kind: "no_edit" }))).toEqual({
      status: "invalid",
    });
  });

  it("maps a candidate immediately after a recent insertion", async () => {
    const tracker = new HistoryTracker();
    tracker.open(uri, "old");
    tracker.record({
      fileId: uri,
      changes: [{ offset: 0, length: 3, text: "new" }],
      afterText: "new",
    });
    tracker.record({
      fileId: uri,
      changes: [{ offset: 0, length: 0, text: "x" }],
      afterText: "xnew",
    });
    expect(
      await generateNextEdit(
        { ...fixture("xnew"), history: tracker.getRecords() },
        provider({ kind: "edit", anchor: "new", occurrence: 0, replacement: "old" }),
      ),
    ).toEqual({ status: "suppressed" });
  });

  it("allows a new edit at the location of a recent deletion", async () => {
    const tracker = new HistoryTracker();
    tracker.open(uri, "ab");
    tracker.record({ fileId: uri, changes: [{ offset: 0, length: 1, text: "" }], afterText: "b" });
    expect(
      await generateNextEdit(
        { ...fixture("b"), history: tracker.getRecords() },
        provider({ kind: "edit", anchor: "b", occurrence: 0, replacement: "c" }),
      ),
    ).toMatchObject({ status: "edit" });
  });

  it("suppresses horizontal formatting on a non-final line", async () => {
    expect(
      await generateNextEdit(
        fixture("let x = 1;\nlet y = 2;"),
        provider({ kind: "edit", anchor: "let x = 1;", occurrence: 0, replacement: "let x  = 1;" }),
      ),
    ).toEqual({ status: "suppressed" });
  });

  it("rejects a completed provider response without text", async () => {
    expect(
      await generateNextEdit(fixture("x"), {
        request: vi.fn().mockResolvedValue({ status: "completed" }),
      }),
    ).toEqual({ status: "invalid" });
  });
});
