import { describe, expect, it, vi } from "vite-plus/test";
import { createTestFaker } from "../fixtures/faker";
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
  const response =
    typeof value === "object" && value !== null && "edit" in value
      ? value
      : { edit: JSON.stringify(value) === '{"kind":"no_edit"}' ? null : value };
  return {
    request: vi.fn(async (_input: { input: string | PromptPartition }) => ({
      status: "completed" as const,
      text: JSON.stringify(response),
    })),
  };
}

function inputAt(service: ReturnType<typeof provider>, index = 0): string | PromptPartition {
  const call = service.request.mock.calls[index];
  if (!call) throw new Error(`missing provider call ${index}`);
  return call[0].input;
}

describe("generateNextEdit", () => {
  it("requests a strict schema for a single next edit", async () => {
    const service = provider({ kind: "no_edit" });
    await generateNextEdit(fixture("x"), service);
    expect(service.request.mock.calls[0]![0]).toMatchObject({
      responseSchema: {
        name: "next_edit",
        strict: true,
        schema: { type: "object", required: ["edit"], additionalProperties: false },
      },
    });
  });
  it("accepts the strict single-edit envelope and its null abstention", async () => {
    expect(await generateNextEdit(fixture("x"), provider({ edit: null }))).toEqual({
      status: "no_edit",
    });
    expect(
      await generateNextEdit(
        fixture("x"),
        provider({ edit: { kind: "edit", anchor: "x", occurrence: 0, replacement: "y" } }),
      ),
    ).toMatchObject({ status: "edit", edit: { expectedText: "x", text: "y" } });
  });

  it("rejects legacy raw single-edit responses", async () => {
    const service = {
      request: vi
        .fn()
        .mockResolvedValue({ status: "completed", text: JSON.stringify({ kind: "no_edit" }) }),
    };
    expect(await generateNextEdit(fixture("x"), service)).toEqual({ status: "invalid" });
  });

  it("rejects a no_edit object inside the strict envelope", async () => {
    expect(await generateNextEdit(fixture("x"), provider({ edit: { kind: "no_edit" } }))).toEqual({
      status: "invalid",
    });
  });

  it.each([42, []])("rejects a non-object edit member in the strict envelope", async (edit) => {
    expect(await generateNextEdit(fixture("x"), provider({ edit }))).toEqual({ status: "invalid" });
  });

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
    ["function sayHello() {\n  todo();\n}", "function sayHello() {\n  \n}"],
    ["todo()", ""],
    ["::", ""],
    ["->", ""],
    ["..", ""],
  ])(
    "suppresses removal of unfinished work even inside a wider anchor",
    async (anchor, replacement) => {
      expect(
        await generateNextEdit(
          fixture(anchor),
          provider({ kind: "edit", anchor, occurrence: 0, replacement }),
        ),
      ).toMatchObject({ status: "suppressed" });
    },
  );

  it("allows a replacement that adds different work", async () => {
    const anchor = "function sayHello() {\n  todo();\n}";
    const replacement = "function sayHello() {\n  greet();\n}";
    expect(
      await generateNextEdit(
        fixture(anchor),
        provider({ kind: "edit", anchor, occurrence: 0, replacement }),
      ),
    ).toMatchObject({ status: "edit", edit: { expectedText: anchor, text: replacement } });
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
        ...(change.origin === undefined ? {} : { origin: change.origin }),
      });
    }
    return { ...fixture(text), history: tracker.getRecords() };
  }

  it("allows propagating a user shortening an identifier while rejecting unrelated deletion", async () => {
    const req = chain("function getItems() {}\ngetItems();\ntodo();", [
      { from: "getItems", to: "getItem" },
    ]);
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: "s", occurrence: 0, replacement: "" }),
      ),
    ).toMatchObject({ status: "edit", edit: { expectedText: "s", text: "" } });
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: "todo()", occurrence: 0, replacement: "" }),
      ),
    ).toMatchObject({ status: "suppressed", reason: "destructive" });
  });

  it("does not treat an unrelated identifier deletion as history propagation", async () => {
    expect(
      await generateNextEdit(
        fixture("const value = 1;"),
        provider({ kind: "edit", anchor: "value", occurrence: 0, replacement: "" }),
      ),
    ).toEqual({ status: "suppressed", reason: "destructive" });
  });

  it.each(["\n", "\r\n"])(
    "suppresses replacing an identifier with the following line (%j)",
    async (eol) => {
      const returnLine = 'return Buffer.from(JSON.stringify(value)).toString("base64url");';
      const source = `  con${eol}  ${returnLine}${eol}`;
      expect(
        await generateNextEdit(
          fixture(source),
          provider({ kind: "edit", anchor: "con", occurrence: 0, replacement: returnLine }),
        ),
      ).toEqual({ status: "suppressed", reason: "destructive" });
      expect(
        await generateNextEdit(
          fixture(source),
          provider({
            kind: "edit",
            anchor: "con",
            occurrence: 0,
            replacement: "console.log(value)",
          }),
        ),
      ).toMatchObject({ status: "edit" });
    },
  );

  it("propagates a shortened astral identifier across a preceding astral character", async () => {
    const req = chain("𐐀𐐁; 𐐀𐐁", [{ from: "𐐁", to: "" }]);

    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: "𐐁", occurrence: 0, replacement: "" }),
      ),
    ).toMatchObject({ status: "edit", edit: { expectedText: "𐐁", text: "" } });
  });

  it("propagates shortening before another astral identifier character", async () => {
    const req = chain("𐐁𝐀; 𐐁𝐀", [{ from: "𐐁", to: "" }]);

    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: "𐐁𝐀", occurrence: 0, replacement: "𝐀" }),
      ),
    ).toMatchObject({ status: "edit", edit: { expectedText: "𐐁𝐀", text: "𝐀" } });
  });

  it("does not classify deletion of the whole identifier as a propagated shortening", async () => {
    const req = chain("x; x", [{ from: "x", to: "" }]);

    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: "x", occurrence: 0, replacement: "" }),
      ),
    ).toEqual({ status: "suppressed", reason: "destructive" });
  });

  it("keeps snapshot context stable while cursor and history change", async () => {
    const withHistory = chain("const old = 1;", [{ from: "old", to: "current" }]);
    const withoutHistory = fixture(withHistory.snapshot.text);
    withoutHistory.snapshot.cursor = withoutHistory.context.cursor = 4;
    withoutHistory.snapshot.selection = withoutHistory.context.selection = { start: 4, end: 4 };
    const service = provider({ kind: "no_edit" });
    await generateNextEdit(withHistory, service);
    await generateNextEdit(withoutHistory, service);
    const first = promptParts(inputAt(service));
    const second = promptParts(inputAt(service, 1));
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
    const input = promptData(inputAt(service));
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
    const input = promptData(inputAt(service));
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
    const input = promptData(inputAt(service));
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
    const input = promptData(inputAt(service));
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
    expect(JSON.stringify(inputAt(service))).not.toContain("SECRET");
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

  it("updates a distant multiline call after a signature change and unrelated edit", async () => {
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
    const input = promptData(inputAt(service));
    expect(input.active.text).toBe(req.snapshot.text);
    expect(input.history).toMatchObject([
      {
        kind: "replacement",
        changes: [{ removedText: oldDeclaration, insertedText: newDeclaration }],
      },
      { kind: "replacement", changes: [{ removedText: '"before"', insertedText: '"after"' }] },
    ]);
  });

  it("maps one replacement spanning related references while preserving another scope", async () => {
    const before =
      "function render(size: number) {\n  draw(size);\n  const note = 'keep';\n  log(size);\n}\nfunction other(size: number) {\n  return size;\n}";
    const req = chain(before, [{ from: "render(size: number)", to: "render(width: number)" }]);
    const anchor = "draw(size);\n  const note = 'keep';\n  log(size);";
    const replacement = "draw(width);\n  const note = 'keep';\n  log(width);";
    const service = provider({ kind: "edit", anchor, occurrence: 0, replacement });
    const result = await generateNextEdit(req, service);
    const start = req.snapshot.text.indexOf(anchor);
    expect(start).toBeGreaterThanOrEqual(0);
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
      "function render(width: number) {\n  draw(width);\n  const note = 'keep';\n  log(width);\n}\nfunction other(size: number) {\n  return size;\n}",
    );
    const input = promptData(inputAt(service));
    expect(input.active.text).toBe(req.snapshot.text);
    expect(input.history).toMatchObject([
      {
        kind: "replacement",
        changes: [{ removedText: "render(size: number)", insertedText: "render(width: number)" }],
      },
    ]);
  });

  it("suppresses a broad reference update that also reverses a newer user edit", async () => {
    const req = chain("draw(size);\nconst note = 'old';\nlog(size);", [
      { from: "'old'", to: "'new'" },
    ]);
    expect(
      await generateNextEdit(
        req,
        provider({
          kind: "edit",
          anchor: req.snapshot.text,
          occurrence: 0,
          replacement: "draw(width);\nconst note = 'old';\nlog(width);",
        }),
      ),
    ).toEqual({ status: "suppressed" });
  });

  it("allows a broad reference update that preserves the newer edit and old spelling elsewhere", async () => {
    const req = chain("draw(size);\nconst note = 'old';\nlog(size);\nconst label = 'old';", [
      { from: "const note = 'old'", to: "const note = 'new'" },
    ]);
    const replacement = "draw(width);\nconst note = 'new';\nlog(width);\nconst label = 'old';";
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      ),
    ).toEqual({
      status: "edit",
      edit: {
        uri,
        version: 7,
        start: 0,
        end: req.snapshot.text.length,
        text: replacement,
        expectedText: req.snapshot.text,
      },
    });
  });

  it("suppresses a grouped inverse after a later length-changing edit on the same line", async () => {
    const req = chain("let x = 1; draw(size); note('old'); log(size);", [
      { from: "'old'", to: "'new'" },
      { from: "let x = 1;", to: "let longerName = 123;" },
    ]);
    const anchor = "draw(size); note('new'); log(size);";
    expect(
      await generateNextEdit(
        req,
        provider({
          kind: "edit",
          anchor,
          occurrence: 0,
          replacement: "draw(width); note('old'); log(width);",
        }),
      ),
    ).toEqual({ status: "suppressed" });
  });

  it("suppresses an inverse within repeated long surrounding context", async () => {
    const first =
      "configure(defaultOptions, 1, 2, 3, 4, 5, 6, 'before', 7, 8, 9, 10, 11, 12, 13, otherOptions);";
    const second = first.replace("'before'", "'second'");
    const req = chain(
      `draw(size);\n// first configuration\n${first}\n${second}\n// end configuration\nlog(size);`,
      [{ from: "'before'", to: "'after'" }],
    );
    const replacement = req.snapshot.text
      .replace("draw(size)", "draw(width)")
      .replace("'after'", "'before'")
      .replace("log(size)", "log(width)");
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      ),
    ).toEqual({ status: "suppressed" });
  });

  it.each([
    ["reverts the first call", '"before"', '"second"', "suppressed"],
    ["changes only the second call", '"after"', '"before"', "edit"],
  ])(
    "classifies a grouped edit that %s with repeated flanks",
    async (_name, first, second, status) => {
      const before =
        'draw(size);\nconfigure(defaultOptions, 1, 2, 3, 4, 5, 6, "before", 7, 8, 9, 10, 11, 12, 13, otherOptions);\nconfigure(defaultOptions, 1, 2, 3, 4, 5, 6, "second", 7, 8, 9, 10, 11, 12, 13, otherOptions);\nlog(size);';
      const req = chain(before, [{ from: '"before"', to: '"after"' }]);
      const replacement =
        `draw(width);\nconfigure(defaultOptions, 1, 2, 3, 4, 5, 6, ${first}, 7, 8, 9, 10, 11, 12, 13, otherOptions);\n` +
        `configure(defaultOptions, 1, 2, 3, 4, 5, 6, ${second}, 7, 8, 9, 10, 11, 12, 13, otherOptions);\nlog(width);`;
      const result = await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      );
      if (status === "suppressed") expect(result).toEqual({ status: "suppressed" });
      else expect(result).toMatchObject({ status: "edit", edit: { text: replacement } });
    },
  );

  it.each([
    ["swaps calls and changes the other value", ['"before"', '"after"']],
    ["adds a call", ['"after"', '"second"', '"before"']],
  ])("allows a grouped edit that %s while preserving the newer value", async (_name, values) => {
    const line = (value: string) =>
      `configure(defaultOptions, 1, 2, 3, 4, 5, 6, ${value}, 7, 8, 9, 10, 11, 12, 13, otherOptions);`;
    const req = chain(`draw(size);\n${line('"before"')}\n${line('"second"')}\nlog(size);`, [
      { from: '"before"', to: '"after"' },
    ]);
    const replacement = `draw(width);\n${values.map(line).join("\n")}\nlog(width);`;
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      ),
    ).toMatchObject({ status: "edit", edit: { text: replacement } });
  });

  it("suppresses an inverse at the later of two calls with repeated flanks", async () => {
    const line = (value: string) =>
      `configure(defaultOptions, 1, 2, 3, 4, 5, 6, ${value}, 7, 8, 9, 10, 11, 12, 13, otherOptions);`;
    const req = chain(`draw(size);\n${line('"second"')}\n${line('"before"')}\nlog(size);`, [
      { from: '"before"', to: '"after"' },
    ]);
    const replacement = `draw(width);\n${line('"second"')}\n${line('"before"')}\nlog(width);`;
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      ),
    ).toEqual({ status: "suppressed" });
  });

  it.each([
    [
      "function render(size) {\n  draw(size);\n  log(size);\n}",
      "function render(size) {\n  draw(width);\n  log(width);\n}",
    ],
    [
      "function render(size) { draw(size); log(size); }",
      "function render(size) { draw(width); log(width); }",
    ],
  ])(
    "suppresses a declaration reversal despite retained later references",
    async (before, replacement) => {
      const req = chain(before, [{ from: "render(size)", to: "render(width)" }]);
      expect(
        await generateNextEdit(
          req,
          provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
        ),
      ).toEqual({ status: "suppressed" });
    },
  );

  it.each([
    ["renamed callee", (line: string) => line.replace("configure(", "configureCurrent(")],
    ["renamed argument", (line: string) => line.replace("otherOptions", "currentOptions")],
  ])("allows a grouped edit preserving the newer value with a %s", async (_name, rename) => {
    const line = (value: string) =>
      `configure(defaultOptions, 1, 2, 3, 4, 5, 6, ${value}, 7, 8, 9, 10, 11, 12, 13, otherOptions);`;
    const req = chain(`draw(size);\n${line('"before"')}\n${line('"second"')}\nlog(size);`, [
      { from: '"before"', to: '"after"' },
    ]);
    const replacement = `draw(width);\n${rename(line('"after"'))}\n${line('"before"')}\n${line('"second"')}\nlog(width);`;
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      ),
    ).toMatchObject({ status: "edit", edit: { text: replacement } });
  });

  it("allows a grouped edit with the old value at the end of another line", async () => {
    const req = chain("draw(size);\n// mode before\n// mode other\nlog(size);", [
      { from: "before", to: "after" },
    ]);
    const replacement = "draw(width);\n// mode after\n// mode before\nlog(width);";
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      ),
    ).toMatchObject({ status: "edit", edit: { text: replacement } });
  });

  it("allows an old literal in repeated syntax when the changed primary stays intact", async () => {
    const req = chain('const primary = palette("red");\nconst secondary = palette("blue");', [
      { from: '"red"', to: '"green"' },
    ]);
    const replacement = 'const primary = palette("green");\nconst secondary = palette("red");';
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      ),
    ).toMatchObject({ status: "edit", edit: { text: replacement } });
  });

  it.each([
    ["old\nconst label = 1;", "old\nconst label = 2;"],
    ["const label = 1;\nold", "const label = 2;\nold"],
  ])("suppresses a broad inverse at an anchor edge", async (before, replacement) => {
    const req = chain(before, [{ from: "old", to: "new" }]);
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      ),
    ).toEqual({ status: "suppressed" });
  });

  it.each([
    [
      'const primary = palette("red");\ndraw(primary);',
      'const primary = palettes.standard("green");\nconst fallback = palette("red");\ndraw(primary, fallback);',
    ],
    [
      'const primary = palette("red");\ndraw(primary);',
      `const primary = palettes.standard('green');\nconst fallback = palette("red");\ndraw(primary, fallback);`,
    ],
    [
      'const primary = palette("red"); draw(primary);',
      'const primary = palettes.standard("green"), fallback = palette("red"); draw(primary, fallback);',
    ],
  ])(
    "allows old syntax at a new position while preserving the updated value",
    async (before, replacement) => {
      const req = chain(before, [{ from: '"red"', to: '"green"' }]);
      expect(
        await generateNextEdit(
          req,
          provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
        ),
      ).toMatchObject({ status: "edit", edit: { text: replacement } });
    },
  );

  it("allows preserving an adjacent same-batch insertion when restoring deleted text", async () => {
    const before = "draw(size); note(OLD); log(size);";
    const offset = before.indexOf("OLD");
    const current = "draw(size); note(NEW); log(size);";
    const tracker = new HistoryTracker();
    tracker.open(uri, before);
    tracker.record({
      fileId: uri,
      changes: [
        { offset, length: 3, text: "" },
        { offset: offset + 3, length: 0, text: "NEW" },
      ],
      afterText: current,
    });
    const replacement = "draw(width); note(OLDNEW); log(width);";
    expect(
      await generateNextEdit(
        { ...fixture(current), history: tracker.getRecords() },
        provider({ kind: "edit", anchor: current, occurrence: 0, replacement }),
      ),
    ).toMatchObject({ status: "edit", edit: { text: replacement } });
  });

  it("allows a broad edit to restore overwritten historical text without undoing the newest edit", async () => {
    const req = chain("draw(size); note('old'); log(size);", [
      { from: "'old'", to: "'new'" },
      { from: "'new'", to: "'other'" },
    ]);
    const replacement = "draw(width); note('other'); log(width); label('old');";
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      ),
    ).toMatchObject({ status: "edit", edit: { text: replacement } });
  });

  it("allows a broad edit after an insertion overwrites a previous deletion point", async () => {
    const before = "draw(size); note('old'); log(size);";
    const offset = before.indexOf("'old'");
    const deleted = "draw(size); note(); log(size);";
    const current = "draw(size); note('other'); log(size);";
    const tracker = new HistoryTracker();
    tracker.open(uri, before);
    tracker.record({ fileId: uri, changes: [{ offset, length: 5, text: "" }], afterText: deleted });
    tracker.record({
      fileId: uri,
      changes: [{ offset, length: 0, text: "'other'" }],
      afterText: current,
    });
    const req = { ...fixture(current), history: tracker.getRecords() };
    const replacement = "draw(width); note('other'); log(width); label('old');";
    expect(
      await generateNextEdit(
        req,
        provider({ kind: "edit", anchor: req.snapshot.text, occurrence: 0, replacement }),
      ),
    ).toMatchObject({ status: "edit", edit: { text: replacement } });
  });

  it("preserves explicit abstention without history", async () => {
    const service = provider({ kind: "no_edit" });
    expect(await generateNextEdit(fixture("const x = 1;"), service)).toEqual({ status: "no_edit" });
    expect(promptData(inputAt(service)).history).toEqual([]);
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
    const history = promptData(inputAt(service)).history;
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
    const faker = createTestFaker("edits related files and diagnostics");
    const path = `${faker.string.alphanumeric(10)}.ts`;
    const text = faker.lorem.words(4);
    const message = faker.lorem.sentence(3);
    const req = fixture("abc");
    req.context.related.push({
      root: 1,
      path,
      text,
      start: 4,
    });
    req.context.diagnostics.push({ message, start: 1, end: 2, severity: 2 });
    const service = provider({ kind: "no_edit" });
    await generateNextEdit(req, service);
    expect(promptData(inputAt(service))).toMatchObject({
      related: [{ root: 1, path, text, start: 4 }],
      diagnostics: [{ message, start: 1, end: 2, severity: 2 }],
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
      [{ ...valid, changes: [{ offset: 99, removedText: "old", insertedText: "new" }] }],
    ]) {
      const service = provider({ kind: "no_edit" });
      await generateNextEdit({ ...fixture("new"), history }, service);
      expect(promptData(inputAt(service)).history).toEqual([]);
    }
  });

  it("forwards an interior deletion with its direction", async () => {
    const tracker = new HistoryTracker();
    tracker.open(uri, "aSECRETb");
    tracker.record({ fileId: uri, changes: [{ offset: 1, length: 6, text: "" }], afterText: "ab" });
    const service = provider({ kind: "no_edit" });
    await generateNextEdit({ ...fixture("ab"), history: tracker.getRecords() }, service);
    expect(promptData(inputAt(service)).history).toMatchObject([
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
    expect(promptData(inputAt(service)).history).toEqual([]);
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
