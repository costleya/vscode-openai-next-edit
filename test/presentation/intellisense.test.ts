import { describe, expect, it } from "vite-plus/test";
import type { ForegroundEdit, ForegroundSnapshot } from "../../src/lifecycle";
import { reuseCompletion, type CompletedInsertion } from "../../src/reuse";
import {
  reconcileInlineSuggestion,
  type SelectedCompletion,
} from "../../src/presentation/intellisense";

function candidate(text: string, cursor: number, edit: ForegroundEdit): CompletedInsertion {
  const snapshot: ForegroundSnapshot = {
    uri: "file:///a.ts",
    editor: 1,
    version: 1,
    text,
    languageId: "typescript",
    cursor,
    selection: { start: cursor, end: cursor },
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
  };
  return { snapshot, edit };
}

function apply(text: string, edit: ForegroundEdit): string {
  return text.slice(0, edit.start) + edit.text + text.slice(edit.end);
}

function selected(start: number, end: number, text: string): SelectedCompletion {
  return { range: { start, end }, text };
}

describe("reconcileInlineSuggestion", () => {
  it("returns the exact canonical edit when the widget is closed", () => {
    const c = candidate("const x = old;", 10, { start: 10, end: 13, text: "new\nvalue" });
    expect(reconcileInlineSuggestion(c)).toEqual(c.edit);
  });

  it("uses the widget range and preserves the canonical document and suffix", () => {
    const c = candidate("const fo; tail", 8, { start: 8, end: 8, text: "obar" });
    const result = reconcileInlineSuggestion(c, selected(6, 8, "foo"));
    expect(result).toEqual({ start: 6, end: 8, text: "foobar" });
    expect(apply(c.snapshot.text, result!)).toBe("const foobar; tail");
    expect(apply(c.snapshot.text, result!)).toBe(apply(c.snapshot.text, c.edit));
  });

  it("preserves multiline replacement text", () => {
    const c = candidate("fo; tail", 2, { start: 2, end: 2, text: "o\n  bar" });
    const result = reconcileInlineSuggestion(c, selected(0, 2, "foo"));
    expect(result).toEqual({ start: 0, end: 2, text: "foo\n  bar" });
    expect(apply(c.snapshot.text, result!)).toBe("foo\n  bar; tail");
  });

  it("preserves cursor metadata with the widget closed and open", () => {
    for (const postApplyCursor of [0, 5, 999]) {
      const c = candidate("fo; tail", 2, {
        start: 2,
        end: 2,
        text: "o\nbar",
        postApplyCursor,
      });
      expect(reconcileInlineSuggestion(c)).toEqual(c.edit);
      expect(reconcileInlineSuggestion(c, selected(0, 2, "foo"))).toEqual({
        start: 0,
        end: 2,
        text: "foo\nbar",
        postApplyCursor,
      });
    }
  });

  it("allows the cursor at the start of a range ending at the document end", () => {
    const c = candidate("fo", 0, { start: 0, end: 2, text: "foobar" });
    const result = reconcileInlineSuggestion(c, selected(0, 2, "foo"));
    expect(result).toEqual({ start: 0, end: 2, text: "foobar" });
    expect(apply(c.snapshot.text, result!)).toBe("foobar");
  });

  it("reconciles an actual typed-through remainder as selections change and close", () => {
    const original = candidate("; tail", 0, { start: 0, end: 0, text: "foobar" });
    const next = {
      ...original.snapshot,
      version: 2,
      text: "fo; tail",
      cursor: 2,
      selection: { start: 2, end: 2 },
    };
    const reused = reuseCompletion(original, next, [{ start: 0, end: 0, text: "fo" }]);
    expect(reused?.kind).toBe("remainder");
    if (reused?.kind !== "remainder") throw new Error("missing remainder");
    const c = reused.candidate;
    expect(reconcileInlineSuggestion(c, selected(0, 2, "foo"))).toEqual({
      start: 0,
      end: 2,
      text: "foobar",
    });
    expect(reconcileInlineSuggestion(c, selected(1, 2, "oo"))).toEqual({
      start: 1,
      end: 2,
      text: "oobar",
    });
    expect(reconcileInlineSuggestion(c, selected(0, 2, "fuzz"))).toBeUndefined();
    expect(reconcileInlineSuggestion(c)).toEqual({ start: 2, end: 2, text: "obar" });
  });

  it("rejects completions that do not strictly extend the selected text", () => {
    const c = candidate("fo;", 2, { start: 2, end: 2, text: "obar" });
    for (const text of ["foobar", "foobars", "fuzz"]) {
      expect(reconcileInlineSuggestion(c, selected(0, 2, text))).toBeUndefined();
    }
  });

  it("allows a nonempty replacement to extend an explicitly empty selection", () => {
    const c = candidate("fo;", 2, { start: 2, end: 2, text: "obar" });
    expect(reconcileInlineSuggestion(c, selected(0, 2, ""))).toEqual({
      start: 0,
      end: 2,
      text: "foobar",
    });
  });

  it("rejects a widget range that cannot represent the canonical edit", () => {
    const c = candidate("abcdef", 3, { start: 1, end: 5, text: "BCDEmore" });
    expect(reconcileInlineSuggestion(c, selected(2, 4, "CD"))).toBeUndefined();
    const suffixChange = candidate("abcdef", 3, { start: 3, end: 5, text: "DEmore" });
    expect(reconcileInlineSuggestion(suffixChange, selected(1, 3, "bc"))).toBeUndefined();
    const deleted = candidate("abcdef", 3, { start: 0, end: 6, text: "x" });
    expect(reconcileInlineSuggestion(deleted, selected(2, 4, "x"))).toBeUndefined();
  });

  it("rejects invalid widget bounds, ranges crossing lines, and ranges excluding the cursor", () => {
    const c = candidate("ab\ncd", 4, { start: 4, end: 4, text: "ef" });
    const ranges: [number, number][] = [
      [-1, 4],
      [3, 6],
      [4, 3],
      [3.5, 4],
      [3, NaN],
      [3, Infinity],
      [0, 4],
      [0, 2],
      [5, 5],
    ];
    for (const [start, end] of ranges) {
      expect(reconcileInlineSuggestion(c, selected(start, end, "c"))).toBeUndefined();
    }
    expect(
      reconcileInlineSuggestion(
        { ...c, snapshot: { ...c.snapshot, cursor: NaN } },
        selected(3, 4, "c"),
      ),
    ).toBeUndefined();
  });

  it("rejects either widget boundary splitting a surrogate pair or CRLF", () => {
    for (const pair of ["😀", "\r\n"]) {
      const text = `a${pair}b`;
      const startSplit = candidate(text, 2, { start: 2, end: 2, text: "xy" });
      const endSplit = candidate(text, 2, { start: 2, end: 2, text: "xy" });
      expect(reconcileInlineSuggestion(startSplit, selected(2, 3, "x"))).toBeUndefined();
      expect(reconcileInlineSuggestion(endSplit, selected(1, 2, text.slice(1, 2)))).toBeUndefined();
      expect(reconcileInlineSuggestion(startSplit, selected(2, 2, "x"))).toBeUndefined();
    }
  });
});
