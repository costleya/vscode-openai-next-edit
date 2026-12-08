import { describe, expect, it, vi } from "vite-plus/test";
import {
  createForegroundCoordinator,
  type ForegroundEdit,
  type ForegroundSnapshot,
} from "../src/lifecycle";
import {
  deletedBeforeCursor,
  inFlightCompletionAfterChanges,
  inFlightCompletionAfterTyping,
  reuseCompletion,
  type CompletedInsertion,
} from "../src/reuse";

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

function afterDeletion(s: ForegroundSnapshot, start: number): ForegroundSnapshot {
  return {
    ...s,
    version: s.version + 1,
    text: s.text.slice(0, start) + s.text.slice(s.cursor),
    cursor: start,
    selection: { start, end: start },
  };
}

describe("in-flight completion after edits", () => {
  it("preserves a response when mixed edits restore the original cursor context", () => {
    const original = candidate("hello");
    const current = { ...original.snapshot, version: original.snapshot.version + 2 };
    expect(inFlightCompletionAfterChanges(original.edit, original.snapshot, current)).toEqual({
      kind: "remainder",
      candidate: { snapshot: current, edit: original.edit },
    });
  });

  it("repairs a duplicate dot after mixed edits leave a typed dot", () => {
    const text = "process.stdout";
    const cursor = text.length;
    const original = {
      ...snapshot(),
      text,
      cursor,
      selection: { start: cursor, end: cursor },
    };
    const current = {
      ...original,
      version: original.version + 3,
      text: `${text}.`,
      cursor: cursor + 1,
      selection: { start: cursor + 1, end: cursor + 1 },
    };
    expect(
      inFlightCompletionAfterChanges(
        { start: cursor, end: cursor, text: "..write()" },
        original,
        current,
      ),
    ).toEqual({
      kind: "remainder",
      candidate: {
        snapshot: current,
        edit: { start: cursor + 1, end: cursor + 1, text: "write()" },
      },
    });
  });

  it("accepts successive local deletions and rebases the eventual response", () => {
    const original = candidate("hello");
    const first = afterDeletion(original.snapshot, 5);
    const second = afterDeletion(first, 4);
    expect(deletedBeforeCursor(original.snapshot, first, [{ start: 5, end: 6, text: "" }])).toBe(
      true,
    );
    expect(deletedBeforeCursor(first, second, [{ start: 4, end: 5, text: "" }])).toBe(true);
    expect(inFlightCompletionAfterChanges(original.edit, original.snapshot, second)).toEqual({
      kind: "remainder",
      candidate: { snapshot: second, edit: { start: 4, end: 4, text: "rehello" } },
    });
    const restored = {
      ...second,
      text: "beforehello;after",
      cursor: 11,
      selection: { start: 11, end: 11 },
    };
    expect(inFlightCompletionAfterChanges(original.edit, original.snapshot, restored)).toEqual({
      kind: "consumed",
    });
    expect(
      inFlightCompletionAfterChanges(original.edit, original.snapshot, {
        ...restored,
        text: "beforehelp;after",
        cursor: 10,
      }),
    ).toBeUndefined();
  });

  it("rejects deletions with changed identity, eligibility, revision, cursor, or document", () => {
    const previous = snapshot();
    const next = afterDeletion(previous, 5);
    const change = [{ start: 5, end: 6, text: "" }];
    for (const invalid of [
      { uri: "file:///b.ts" },
      { editor: 2 },
      { languageId: "rust" },
      { configurationRevision: 2 },
      { credentialRevision: 2 },
      { version: 3 },
      { enabled: false },
      { cursor: 4, selection: { start: 4, end: 4 } },
      { text: "befor;changed" },
    ]) {
      expect(deletedBeforeCursor(previous, { ...next, ...invalid }, change)).toBe(false);
    }
    expect(deletedBeforeCursor({ ...previous, focused: false }, next, change)).toBe(false);
  });

  it("rejects forward, replacement, nonlocal, malformed and multiple changes", () => {
    const previous = snapshot();
    const next = afterDeletion(previous, 5);
    for (const changes of [
      [],
      [{ start: 6, end: 7, text: "" }],
      [{ start: 5, end: 6, text: "x" }],
      [{ start: 4, end: 5, text: "" }],
      [{ start: -1, end: 6, text: "" }],
      [{ start: 5.5, end: 6, text: "" }],
      [
        { start: 5, end: 6, text: "" },
        { start: 4, end: 5, text: "" },
      ],
    ])
      expect(deletedBeforeCursor(previous, next, changes)).toBe(false);
    const long = {
      ...previous,
      text: "x".repeat(10000),
      cursor: 10000,
      selection: { start: 10000, end: 10000 },
    };
    expect(
      deletedBeforeCursor(long, afterDeletion(long, 0), [{ start: 0, end: 10000, text: "" }]),
    ).toBe(false);
  });

  it.each(["😀", "\r\n"])("rejects deletions splitting %j", (pair) => {
    const previous = {
      ...snapshot(),
      text: `a${pair}b`,
      cursor: 3,
      selection: { start: 3, end: 3 },
    };
    const next = afterDeletion(previous, 2);
    expect(deletedBeforeCursor(previous, next, [{ start: 2, end: 3, text: "" }])).toBe(false);
  });

  it.each(["😀", "\r\n"])("rejects a projected completion split inside %j", (pair) => {
    const original = candidate(pair + "tail");
    const [current] = typed(original, pair.slice(0, 1));
    expect(
      inFlightCompletionAfterChanges(original.edit, original.snapshot, current),
    ).toBeUndefined();
  });

  it("rejects non-insertion responses and changed suffixes", () => {
    const original = candidate("hello");
    const [current] = typed(original, "he");
    expect(
      inFlightCompletionAfterChanges({ ...original.edit, start: 5 }, original.snapshot, current),
    ).toBeUndefined();
    expect(
      inFlightCompletionAfterChanges(original.edit, original.snapshot, {
        ...current,
        text: "beforehe;other",
      }),
    ).toBeUndefined();
    expect(
      inFlightCompletionAfterChanges(original.edit, original.snapshot, {
        ...current,
        text: "beforehelloo;after",
        cursor: 12,
      }),
    ).toBeUndefined();
  });
});

describe("completed insertion reuse", () => {
  it.each([
    ["// Comment\u2028const text = `\nprocess.stdout", ".", "..write()", ".write()"],
    ["<!-- /*\nconst text = `\n*/\nprocess.stdout", ".", "..write()", ".write()"],
    ["#!/usr/bin/env node\nprocess.stdout", ".", "..write()", "write()"],
    ["process.stdout", ".process", "..process.stdout.write()", ".stdout.write()"],
    ["process.stdout", ".other", "..write()", undefined],
    ["process.stdout", ".", "write()", undefined],
  ] as const)(
    "reconciles an in-flight member response after %j and typing %j",
    (text, input, response, expected) => {
      const cursor = text.length;
      const original: CompletedInsertion = {
        snapshot: { ...snapshot(), text, cursor, selection: { start: cursor, end: cursor } },
        edit: { start: cursor, end: cursor, text: response },
      };
      const [next] = typed(original, input);
      const result = inFlightCompletionAfterTyping(original.edit, original.snapshot, next, input);
      expect(result?.kind === "remainder" ? result.candidate.edit.text : result).toBe(expected);
    },
  );

  it("leaves a simple receiver's valid member response unchanged", () => {
    const text = "process";
    const cursor = text.length;
    const original: CompletedInsertion = {
      snapshot: { ...snapshot(), text, cursor, selection: { start: cursor, end: cursor } },
      edit: { start: cursor, end: cursor, text: ".write()" },
    };
    const [next] = typed(original, ".");

    expect(inFlightCompletionAfterTyping(original.edit, original.snapshot, next, ".")).toEqual({
      kind: "remainder",
      candidate: {
        snapshot: next,
        edit: { start: next.cursor, end: next.cursor, text: "write()" },
      },
    });
  });

  it("keeps a non-identifier member response on the ordinary prefix-reuse path", () => {
    const text = "process.stdout";
    const cursor = text.length;
    const original: CompletedInsertion = {
      snapshot: { ...snapshot(), text, cursor, selection: { start: cursor, end: cursor } },
      edit: { start: cursor, end: cursor, text: ".!" },
    };
    const [next] = typed(original, ".");

    expect(inFlightCompletionAfterTyping(original.edit, original.snapshot, next, ".")).toEqual({
      kind: "remainder",
      candidate: { snapshot: next, edit: { start: next.cursor, end: next.cursor, text: "!" } },
    });
  });

  it("does not repair a duplicate-dot response into a non-identifier token", () => {
    const text = "process.stdout";
    const cursor = text.length;
    const original: CompletedInsertion = {
      snapshot: { ...snapshot(), text, cursor, selection: { start: cursor, end: cursor } },
      edit: { start: cursor, end: cursor, text: "..!" },
    };
    const [next] = typed(original, ".");

    expect(inFlightCompletionAfterTyping(original.edit, original.snapshot, next, ".")).toEqual({
      kind: "remainder",
      candidate: { snapshot: next, edit: { start: next.cursor, end: next.cursor, text: ".!" } },
    });
  });

  it("preserves the response bytes when an in-flight edit has an explicit cursor target", () => {
    const original: CompletedInsertion = {
      snapshot: { ...snapshot(), text: "output" },
      edit: { start: 6, end: 6, text: "..write()", postApplyCursor: 15 },
    };
    const [next] = typed(original, ".");
    expect(inFlightCompletionAfterTyping(original.edit, original.snapshot, next, ".")).toEqual({
      kind: "remainder",
      candidate: { snapshot: next, edit: { ...original.edit, start: 7, end: 7, text: ".write()" } },
    });
  });

  it.each([
    { target: 0, valid: true },
    { target: -1, valid: false },
  ])(
    "preserves cursor target $target through reuse and validates publication",
    async ({ target, valid }) => {
      const base = candidate("hello");
      const original = { ...base, edit: { ...base.edit, postApplyCursor: target } };
      const [next, changes] = typed(original, "hel");
      const host = {
        snapshot: () => next,
        context: vi.fn(async () => "context"),
        history: vi.fn(async () => "history"),
        intent: vi.fn(async () => "intent"),
        request: vi.fn(async () => undefined),
        present: vi.fn(),
        clear: vi.fn(),
        apply: vi.fn(() => true),
        reveal: vi.fn(),
      };
      const coordinator = createForegroundCoordinator(host);
      const result = reuseCompletion(original, next, changes);
      expect(result?.kind).toBe("remainder");
      if (result?.kind !== "remainder") throw new Error("missing remainder");
      const edit = { start: 9, end: 9, text: "lo", postApplyCursor: target };
      expect(result.candidate.edit).toEqual(edit);
      expect(coordinator.publish(result.candidate.snapshot, result.candidate.edit)).toBe(valid);
      if (valid) {
        expect(host.present).toHaveBeenCalledWith(edit, next);
        expect(await coordinator.accept()).toBe(true);
        expect(host.apply).toHaveBeenCalledWith(edit, next);
      } else {
        expect(host.present).not.toHaveBeenCalled();
        expect(await coordinator.accept()).toBe(false);
        expect(host.apply).not.toHaveBeenCalled();
      }
    },
  );

  it("publishes a current remainder through the coordinator without requesting work, and rejects stale publication", async () => {
    const original = candidate("hello");
    const [next, changes] = typed(original, "hel");
    let active = next;
    const host = {
      snapshot: () => active,
      context: vi.fn(async () => "context"),
      history: vi.fn(async () => "history"),
      intent: vi.fn(async () => "intent"),
      request: vi.fn(async () => undefined),
      present: vi.fn(),
      clear: vi.fn(),
      apply: vi.fn(() => true),
      reveal: vi.fn(),
    };
    const coordinator = createForegroundCoordinator(host);
    const result = reuseCompletion(original, next, changes);
    expect(result?.kind).toBe("remainder");
    if (result?.kind !== "remainder") throw new Error("missing remainder");
    expect(coordinator.publish(result.candidate.snapshot, result.candidate.edit)).toBe(true);
    expect(host.present).toHaveBeenCalledWith({ start: 9, end: 9, text: "lo" }, next);
    expect(await coordinator.accept()).toBe(true);
    expect(host.apply).toHaveBeenCalledWith({ start: 9, end: 9, text: "lo" }, next);

    expect(coordinator.publish(result.candidate.snapshot, result.candidate.edit)).toBe(true);
    const [consumedSnapshot, consumedChanges] = typed(result.candidate, "lo");
    active = consumedSnapshot;
    expect(reuseCompletion(result.candidate, consumedSnapshot, consumedChanges)).toEqual({
      kind: "consumed",
    });
    coordinator.invalidate();
    expect(host.clear).toHaveBeenCalledTimes(2);
    expect(coordinator.publish(result.candidate.snapshot, result.candidate.edit)).toBe(false);
    expect(host.present).toHaveBeenCalledTimes(2);
    expect(host.context).not.toHaveBeenCalled();
    expect(host.history).not.toHaveBeenCalled();
    expect(host.intent).not.toHaveBeenCalled();
    expect(host.request).not.toHaveBeenCalled();
  });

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
