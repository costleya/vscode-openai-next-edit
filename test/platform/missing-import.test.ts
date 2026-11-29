import { describe, expect, it, vi } from "vite-plus/test";
import type * as VSCode from "vscode";
import type { ForegroundEdit, ForegroundSnapshot } from "../../src/lifecycle";
import { missingImportCursor } from "../../src/platform/missing-import";

function harness(text = "header\nmissing();\n", cursor = text.indexOf("missing") + 7) {
  const uri = { toString: () => "file:///main.ts" };
  const positionAt = (offset: number) => {
    const lines = text.slice(0, offset).split("\n");
    return { line: lines.length - 1, character: lines.at(-1)!.replace(/\r$/, "").length };
  };
  const offsetAt = (position: { line: number; character: number }) => {
    const lines = text.split("\n");
    return (
      lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) +
      position.character
    );
  };
  const document = { uri, positionAt, offsetAt } as unknown as VSCode.TextDocument;
  const snapshot = {
    uri: uri.toString(),
    text,
    cursor,
    languageId: "typescript",
  } as ForegroundSnapshot;
  const executeCommand = vi.fn();
  const api = {
    commands: { executeCommand },
    Range: class {
      constructor(
        public start: unknown,
        public end: unknown,
      ) {}
    },
  } as unknown as typeof VSCode;
  const edit = (start: number, end: number, newText: string, extra = {}) => ({
    range: { start: positionAt(start), end: positionAt(end) },
    newText,
    ...extra,
  });
  const action = (edits: ReturnType<typeof edit>[]) => ({
    kind: { value: "source.addMissingImports.ts" },
    edit: { entries: () => [[uri, edits]] },
  });
  const run = (model: ForegroundEdit) =>
    missingImportCursor(api, document, snapshot, model, new AbortController().signal);
  return { snapshot, executeCommand, edit, action, run };
}

describe("native missing import matching", () => {
  it("handles a cursor at document start and an import below it", async () => {
    const h = harness("missing();\nheader", 0);
    const added = '\nimport { missing } from "./lib";';
    h.executeCommand.mockResolvedValue([
      h.action([h.edit(h.snapshot.text.length, h.snapshot.text.length, added)]),
    ]);
    expect(
      await h.run({ start: h.snapshot.text.length, end: h.snapshot.text.length, text: added }),
    ).toBe(0);
  });

  it("normalizes CRLF and preserves a terminated typing line", async () => {
    const h = harness("header\r\nmissing();\r\nnext");
    const added = 'import { missing } from "./lib";\n';
    h.executeCommand.mockResolvedValue([h.action([h.edit(0, 0, added)])]);
    expect(await h.run({ start: 0, end: 0, text: added })).toBe(
      h.snapshot.cursor + added.length + 1,
    );
  });

  it("matches multiple native edits independent of their order", async () => {
    const h = harness();
    h.executeCommand.mockResolvedValue([h.action([h.edit(3, 6, "DER"), h.edit(0, 3, "HEA")])]);
    expect(await h.run({ start: 0, end: 6, text: "HEADER" })).toBe(h.snapshot.cursor);
  });

  it.each(["empty", "overlap", "invalidPosition", "newEol"])(
    "ignores native edits with %s",
    async (scenario) => {
      const h = harness();
      const edits =
        scenario === "empty"
          ? []
          : scenario === "overlap"
            ? [h.edit(0, 4, "HEAD"), h.edit(3, 6, "DER")]
            : scenario === "newEol"
              ? [h.edit(0, 6, "HEADER", { newEol: 2 })]
              : [
                  {
                    ...h.edit(0, 6, "HEADER"),
                    range: { start: { line: 99, character: 0 }, end: { line: 99, character: 1 } },
                  },
                ];
      h.executeCommand.mockResolvedValue([h.action(edits)]);
      expect(await h.run({ start: 0, end: 6, text: "HEADER" })).toBeUndefined();
    },
  );

  it("does not query for a no-op, an unsupported language, or a changed typing line", async () => {
    const h = harness();
    expect(await h.run({ start: 0, end: 6, text: "header" })).toBeUndefined();
    Object.assign(h.snapshot, { languageId: "plaintext" });
    expect(await h.run({ start: 0, end: 6, text: "HEADER" })).toBeUndefined();
    Object.assign(h.snapshot, { languageId: "typescript" });
    expect(await h.run({ start: 7, end: 10, text: "new" })).toBeUndefined();
    expect(h.executeCommand).not.toHaveBeenCalled();
  });
});
