import { describe, expect, it, vi } from "vite-plus/test";
import type { ForegroundEdit, ForegroundSnapshot } from "../src/lifecycle";
import { reuseCompletion, type CompletedInsertion } from "../src/reuse";

const snapshot = (): ForegroundSnapshot => ({
  uri: "file:///a.ts",
  editor: 1,
  version: 1,
  text: "before;after",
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
const candidate = (text = "hello\nworld"): CompletedInsertion => ({
  snapshot: snapshot(),
  edit: { start: 6, end: 6, text },
});
function typed(c: CompletedInsertion, text: string): [ForegroundSnapshot, [ForegroundEdit]] {
  const s = c.snapshot;
  const cursor = s.cursor + text.length;
  return [
    {
      ...s,
      version: s.version + 1,
      text: s.text.slice(0, s.cursor) + text + s.text.slice(s.cursor),
      cursor,
      selection: { start: cursor, end: cursor },
    },
    [{ start: s.cursor, end: s.cursor, text }],
  ];
}

function apply(s: ForegroundSnapshot, edit: ForegroundEdit): string {
  return s.text.slice(0, edit.start) + edit.text + s.text.slice(edit.end);
}

describe("completed insertion reuse", () => {
  it("reuses repeated typing and accepts a multiline remainder without losing the existing suffix", () => {
    const original = candidate();
    const [first, firstChanges] = typed(original, "he");
    const firstResult = reuseCompletion(original, first, firstChanges);
    expect(firstResult?.kind).toBe("remainder");
    if (firstResult?.kind !== "remainder") throw new Error("missing remainder");
    expect(firstResult.candidate).toEqual({
      snapshot: first,
      edit: { start: 8, end: 8, text: "llo\nworld" },
    });
    const [second, secondChanges] = typed(firstResult.candidate, "llo\n");
    const secondResult = reuseCompletion(firstResult.candidate, second, secondChanges);
    expect(secondResult?.kind).toBe("remainder");
    if (secondResult?.kind !== "remainder") throw new Error("missing remainder");
    expect(apply(second, secondResult.candidate.edit)).toBe("beforehello\nworld;after");
  });

  it("avoids requests for remainders and consumed completions, but requests fresh work after invalidation", () => {
    let current: CompletedInsertion | undefined = candidate("hello");
    const request = vi.fn(() => candidate("fresh"));
    function update(next: ForegroundSnapshot, changes: ForegroundEdit[]) {
      const result = current && reuseCompletion(current, next, changes);
      if (result?.kind === "remainder") current = result.candidate;
      else if (result?.kind === "consumed") current = undefined;
      else current = request();
      return result;
    }
    const [first, firstChanges] = typed(current, "hel");
    expect(update(first, firstChanges)?.kind).toBe("remainder");
    const [last, lastChanges] = typed(current!, "lo");
    expect(update(last, lastChanges)).toEqual({ kind: "consumed" });
    expect(request).not.toHaveBeenCalled();
    current = candidate("hello");
    const [diverged, divergentChanges] = typed(current, "x");
    expect(update(diverged, divergentChanges)).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("accepts actual prefix insertion but rejects an IntelliSense replacement", () => {
    const c = candidate("hello");
    const [next, changes] = typed(c, "hel");
    expect(reuseCompletion(c, next, changes)?.kind).toBe("remainder");
    expect(reuseCompletion(c, next, [{ start: 5, end: 6, text: "ehel" }])).toBeUndefined();
  });

  it("rejects divergent typing, deletion, replacement, multiple changes and empty insertion", () => {
    const c = candidate("hello");
    const [next, changes] = typed(c, "he");
    const sparseChanges: ForegroundEdit[] = [];
    sparseChanges.length = 1;
    for (const invalid of [
      [{ start: 6, end: 6, text: "ha" }],
      [{ start: 5, end: 6, text: "" }],
      [{ start: 5, end: 6, text: "he" }],
      [...changes, { start: 6, end: 6, text: "x" }],
      [],
      sparseChanges,
      [{ start: 6, end: 6, text: "" }],
      [{ start: 5, end: 5, text: "he" }],
      [{ start: 6, end: 6, text: "helloo" }],
    ])
      expect(reuseCompletion(c, next, invalid)).toBeUndefined();
  });

  it("rejects changed identity, eligibility, cursor, version and tampered document", () => {
    const c = candidate();
    const [next, changes] = typed(c, "he");
    const invalid: Partial<ForegroundSnapshot>[] = [
      { uri: "file:///b.ts" },
      { editor: 2 },
      { languageId: "javascript" },
      { configurationRevision: 2 },
      { credentialRevision: 2 },
      { version: 1 },
      { version: 3 },
      { version: Number.MAX_SAFE_INTEGER + 1 },
      { cursor: 7 },
      { selection: { start: 7, end: 8 } },
      { selection: { start: 8, end: 9 } },
      { text: "beforEhe;after" },
      { text: "beforehe;altered" },
      { enabled: false },
      { focused: false },
      { snoozed: true },
      { excluded: true },
      { readOnly: true },
      { supported: false },
      { multilineSelection: true },
      { snippetActive: true },
      { tooLarge: true },
      { recentBulkEdit: true },
    ];
    for (const change of invalid)
      expect(reuseCompletion(c, { ...next, ...change }, changes)).toBeUndefined();
    for (const change of invalid.filter((change) => change.version !== 1))
      expect(
        reuseCompletion({ ...c, snapshot: { ...c.snapshot, ...change } }, next, changes),
      ).toBeUndefined();
  });

  it("rejects non-insertion candidates and invalid cursor boundaries", () => {
    const c = candidate();
    const [next, changes] = typed(c, "he");
    for (const edit of [
      { start: 5, end: 6, text: "hello" },
      { start: 5, end: 5, text: "hello" },
      { start: 6, end: 6, text: "" },
      { start: -1, end: -1, text: "hello" },
      { start: NaN, end: NaN, text: "hello" },
    ])
      expect(reuseCompletion({ ...c, edit }, next, changes)).toBeUndefined();
    expect(
      reuseCompletion(
        { ...c, snapshot: { ...c.snapshot, selection: { start: 5, end: 6 } } },
        next,
        changes,
      ),
    ).toBeUndefined();
  });

  it("rejects malformed offsets, edit text, and independently tampered document segments", () => {
    const c = candidate();
    const [next, changes] = typed(c, "he");
    for (const cursor of [-1, 100, NaN, 1.5]) {
      expect(
        reuseCompletion({ ...c, snapshot: { ...c.snapshot, cursor } }, next, changes),
      ).toBeUndefined();
    }
    expect(
      reuseCompletion(
        { ...c, edit: { ...c.edit, text: undefined as unknown as string } },
        next,
        changes,
      ),
    ).toBeUndefined();
    expect(
      reuseCompletion(c, next, [{ ...changes[0], text: undefined as unknown as string }]),
    ).toBeUndefined();
    for (const text of ["beforehe;after!", "beforehX;after", "beforehe;afTer"]) {
      expect(reuseCompletion(c, { ...next, text }, changes)).toBeUndefined();
    }
  });

  it.each(["\r\n", "😀"])(
    "rejects a new cursor splitting %j across insertion and suffix",
    (pair) => {
      const s = { ...snapshot(), text: "before" + pair.slice(1) + "after" };
      const c = { snapshot: s, edit: { start: 6, end: 6, text: pair.slice(0, 1) + "tail" } };
      const [next, changes] = typed(c, pair.slice(0, 1));
      expect(reuseCompletion(c, next, changes)).toBeUndefined();
    },
  );

  it("reuses insertions at either end of a document", () => {
    for (const cursor of [0, 12]) {
      const s = { ...snapshot(), cursor, selection: { start: cursor, end: cursor } };
      const c = { snapshot: s, edit: { start: cursor, end: cursor, text: "hello" } };
      const [next, changes] = typed(c, "he");
      expect(reuseCompletion(c, next, changes)?.kind).toBe("remainder");
    }
  });

  it.each(["\r\n", "😀"])("does not split the %j boundary while consuming a prefix", (pair) => {
    const c = candidate(pair + "tail");
    const [next, changes] = typed(c, pair.slice(0, 1));
    expect(reuseCompletion(c, next, changes)).toBeUndefined();
  });

  it.each(["\r\n", "😀"])("does not reuse across a %j boundary in the document", (pair) => {
    const s = {
      ...snapshot(),
      text: "before" + pair + "after",
      cursor: 7,
      selection: { start: 7, end: 7 },
    };
    const c = { snapshot: s, edit: { start: 7, end: 7, text: "hello" } };
    const [next, changes] = typed(c, "he");
    expect(reuseCompletion(c, next, changes)).toBeUndefined();
  });
});
