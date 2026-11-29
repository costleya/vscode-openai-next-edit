import { describe, expect, it } from "vite-plus/test";
import { HistoryTracker } from "../../src/history/index";
import { createTestFaker } from "../fixtures/faker";

describe("history snapshots", () => {
  it("keeps coherent snapshots for a declaration rename and dependent use", () => {
    const history = new HistoryTracker();
    const before = "function oldName() {}\noldName();\n";
    const renamed = "function newName() {}\noldName();\n";
    const after = "function newName() {}\nnewName();\n";
    history.open("a.ts", before);
    history.record({
      fileId: "a.ts",
      changes: [{ offset: 9, length: 7, text: "newName" }],
      afterText: renamed,
    });
    const saved = history.getRecords();
    history.record({
      fileId: "a.ts",
      changes: [{ offset: 22, length: 7, text: "newName" }],
      afterText: after,
    });
    expect(saved[0]).toMatchObject({
      fileId: "a.ts",
      beforeText: before,
      afterText: renamed,
      kind: "replacement",
    });
    expect(history.getRecords()).toEqual([
      expect.objectContaining({ beforeText: before, afterText: renamed }),
      expect.objectContaining({ beforeText: renamed, afterText: after }),
    ]);
  });

  it.each([
    ["insertion", "abc", 1, 0, "X", "aXbc", undefined, false],
    ["replacement", "abc", 1, 1, "X", "aXc", undefined, false],
    ["deletion", "abc", 1, 1, "", "ac", undefined, false],
    ["selection", "abc", 1, 1, "X", "aXc", undefined, true],
    ["undo", "abc", 1, 1, "X", "aXc", "undo", false],
    ["redo", "abc", 1, 1, "X", "aXc", "redo", false],
    ["assistant", "abc", 1, 1, "X", "aXc", "assistant", false],
  ] as const)("classifies %s", (kind, before, offset, length, text, after, origin, selection) => {
    const history = new HistoryTracker();
    history.open("a", before);
    history.record({
      fileId: "a",
      changes: [{ offset, length, text }],
      afterText: after,
      ...(origin === undefined ? {} : { origin }),
      selection,
    });
    expect(history.getRecords()).toEqual([
      expect.objectContaining({ fileId: "a", beforeText: before, afterText: after, kind }),
    ]);
  });

  it("tracks separate files and uses reopened contents as the next baseline", () => {
    const history = new HistoryTracker();
    history.open("a", "one");
    history.open("b", "two\r\n");
    history.record({
      fileId: "a",
      changes: [{ offset: 3, length: 0, text: "!" }],
      afterText: "one!",
    });
    history.record({
      fileId: "b",
      changes: [{ offset: 3, length: 2, text: "\n" }],
      afterText: "two\n",
    });
    history.close("a");
    history.open("a", "fresh");
    history.record({
      fileId: "a",
      changes: [{ offset: 0, length: 5, text: "new" }],
      afterText: "new",
    });
    expect(history.getRecords()).toEqual([
      expect.objectContaining({ fileId: "b", beforeText: "two\r\n", afterText: "two\n" }),
      expect.objectContaining({ fileId: "a", beforeText: "fresh", afterText: "new" }),
    ]);
  });

  it("records batched edits against one before snapshot", () => {
    const history = new HistoryTracker();
    history.open("a", "cat cat");
    history.record({
      fileId: "a",
      changes: [
        { offset: 0, length: 3, text: "dog" },
        { offset: 4, length: 3, text: "dog" },
      ],
      afterText: "dog dog",
    });
    expect(history.getRecords()).toEqual([
      expect.objectContaining({ beforeText: "cat cat", afterText: "dog dog" }),
    ]);
  });

  it("retains at most fifteen records by default and honors zero", () => {
    const faker = createTestFaker("history record count limit");
    const initial = faker.string.alphanumeric(8);
    const replacements = Array.from(
      { length: 16 },
      (_, index) => `${index + 1}:${faker.string.alphanumeric(8)}`,
    );
    const history = new HistoryTracker();
    history.open("a", initial);
    let beforeText = initial;
    for (const afterText of replacements) {
      history.record({
        fileId: "a",
        changes: [{ offset: 0, length: beforeText.length, text: afterText }],
        afterText,
      });
      beforeText = afterText;
    }
    expect(history.getRecords()).toHaveLength(15);
    expect(
      history.getRecords().map(({ beforeText, afterText }) => [beforeText, afterText]),
    ).toEqual(replacements.slice(1).map((text, index) => [replacements[index], text]));
    const disabled = new HistoryTracker({ maxRecords: 0 });
    const replacement = replacements[0]!;
    disabled.open("a", initial);
    disabled.record({
      fileId: "a",
      changes: [{ offset: 0, length: initial.length, text: replacement }],
      afterText: replacement,
    });
    expect(disabled.getRecords()).toEqual([]);
  });
});

describe("typing bursts and bounds", () => {
  it("coalesces adjacent typing but keeps a completed function and later body edit distinct", () => {
    const h = new HistoryTracker();
    h.open("a", "");
    h.record({
      fileId: "a",
      changes: [{ offset: 0, length: 0, text: "function f() {}" }],
      afterText: "function f() {}",
      timestamp: 0,
    });
    h.record({
      fileId: "a",
      changes: [{ offset: 14, length: 0, text: "return" }],
      afterText: "function f() {return}",
      timestamp: 1,
    });
    h.record({
      fileId: "a",
      changes: [{ offset: 20, length: 0, text: " 1;" }],
      afterText: "function f() {return 1;}",
      timestamp: 2,
    });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ beforeText: "", afterText: "function f() {}" }),
      expect.objectContaining({
        beforeText: "function f() {}",
        afterText: "function f() {return 1;}",
      }),
    ]);
  });

  it("keeps deletion separate from subsequent body typing and undo/redo", () => {
    const h = new HistoryTracker();
    h.open("a", "{old}");
    h.record({
      fileId: "a",
      changes: [{ offset: 1, length: 3, text: "" }],
      afterText: "{}",
      timestamp: 0,
    });
    h.record({
      fileId: "a",
      changes: [{ offset: 1, length: 0, text: "new" }],
      afterText: "{new}",
      timestamp: 1,
    });
    h.record({
      fileId: "a",
      changes: [{ offset: 1, length: 3, text: "" }],
      afterText: "{}",
      origin: "undo",
      timestamp: 2,
    });
    h.record({
      fileId: "a",
      changes: [{ offset: 1, length: 0, text: "new" }],
      afterText: "{new}",
      origin: "redo",
      timestamp: 3,
    });
    expect(
      h.getRecords().map(({ kind, beforeText, afterText }) => [kind, beforeText, afterText]),
    ).toEqual([
      ["deletion", "{old}", "{}"],
      ["insertion", "{}", "{new}"],
      ["undo", "{new}", "{}"],
      ["redo", "{}", "{new}"],
    ]);
  });

  it("honors a zero changed-character limit", () => {
    const h = new HistoryTracker({ maxCharacters: 0 });
    h.open("a", "");
    h.record({ fileId: "a", changes: [{ offset: 0, length: 0, text: "x" }], afterText: "x" });
    expect(h.getRecords()).toEqual([]);
  });
});

it("enforces the default 12000 changed-character budget", () => {
  const faker = createTestFaker("history changed character budget");
  const h = new HistoryTracker();
  const first = faker.string.alphanumeric(6000);
  const second = faker.string.alphanumeric(6001);
  h.open("a", "");
  h.record({ fileId: "a", changes: [{ offset: 0, length: 0, text: first }], afterText: first });
  h.record({
    fileId: "a",
    changes: [{ offset: 6000, length: 0, text: second }],
    afterText: first + second,
  });
  expect(h.getRecords()).toEqual([
    expect.objectContaining({ beforeText: first, afterText: first + second }),
  ]);
});

describe("discontinuities", () => {
  it("preserves history on identical reopen and clears only the changed file on mismatch", () => {
    const h = new HistoryTracker();
    h.open("a", "a");
    h.open("b", "b");
    h.record({ fileId: "a", changes: [{ offset: 1, length: 0, text: "1" }], afterText: "a1" });
    h.record({ fileId: "b", changes: [{ offset: 1, length: 0, text: "1" }], afterText: "b1" });
    h.close("a");
    h.open("a", "a1");
    expect(h.getRecords()).toHaveLength(2);
    h.close("a");
    h.open("a", "external");
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ fileId: "b", beforeText: "b", afterText: "b1" }),
    ]);
  });

  it("clears only the affected file when an event cannot produce its after snapshot", () => {
    const h = new HistoryTracker();
    h.open("a", "a");
    h.open("b", "b");
    h.record({ fileId: "a", changes: [{ offset: 1, length: 0, text: "1" }], afterText: "a1" });
    h.record({ fileId: "b", changes: [{ offset: 1, length: 0, text: "1" }], afterText: "b1" });
    h.record({
      fileId: "a",
      changes: [{ offset: 0, length: 1, text: "x" }],
      afterText: "external",
    });
    h.record({
      fileId: "a",
      changes: [{ offset: 8, length: 0, text: "!" }],
      afterText: "external!",
    });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ fileId: "b", beforeText: "b", afterText: "b1" }),
      expect.objectContaining({ fileId: "a", beforeText: "external", afterText: "external!" }),
    ]);
  });

  it("retains the newest edit when merging a burst would exceed the budget", () => {
    const h = new HistoryTracker({ maxCharacters: 3 });
    h.open("a", "");
    h.record({
      fileId: "a",
      changes: [{ offset: 0, length: 0, text: "abc" }],
      afterText: "abc",
      timestamp: 1,
    });
    h.record({
      fileId: "a",
      changes: [{ offset: 3, length: 0, text: "d" }],
      afterText: "abcd",
      timestamp: 2,
    });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ beforeText: "abc", afterText: "abcd" }),
    ]);
  });
});

describe("same-offset batches", () => {
  it("applies insertions in event order at the shared offset", () => {
    const h = new HistoryTracker();
    h.open("a", "");
    h.record({
      fileId: "a",
      changes: [
        { offset: 0, length: 0, text: "B" },
        { offset: 0, length: 0, text: "A" },
      ],
      afterText: "AB",
    });
    expect(h.getRecords()).toEqual([expect.objectContaining({ beforeText: "", afterText: "AB" })]);
  });

  it("applies a replacement followed by an insertion at the same offset", () => {
    const h = new HistoryTracker();
    h.open("a", "ab");
    h.record({
      fileId: "a",
      changes: [
        { offset: 1, length: 1, text: "X" },
        { offset: 1, length: 0, text: "Y" },
      ],
      afterText: "aYX",
    });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ beforeText: "ab", afterText: "aYX" }),
    ]);
  });
});

describe("history isolation", () => {
  it("records a full document EOL replacement coherently", () => {
    const h = new HistoryTracker();
    h.open("a", "one\r\ntwo\r\n");
    h.record({
      fileId: "a",
      changes: [{ offset: 0, length: 10, text: "one\ntwo\n" }],
      afterText: "one\ntwo\n",
    });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ beforeText: "one\r\ntwo\r\n", afterText: "one\ntwo\n" }),
    ]);
  });

  it("discards an oversized event and stale history only for its file", () => {
    const faker = createTestFaker("history oversized event isolation");
    const oversized = faker.string.alphanumeric(5);
    const h = new HistoryTracker({ maxCharacters: 4 });
    h.open("a", "a");
    h.open("b", "b");
    h.record({ fileId: "a", changes: [{ offset: 1, length: 0, text: "1" }], afterText: "a1" });
    h.record({ fileId: "b", changes: [{ offset: 1, length: 0, text: "1" }], afterText: "b1" });
    h.record({
      fileId: "a",
      changes: [{ offset: 2, length: 0, text: oversized }],
      afterText: `a1${oversized}`,
    });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ fileId: "b", beforeText: "b", afterText: "b1" }),
    ]);
  });

  it("breaks a typing burst when the active file switches even without intervening edits", () => {
    const h = new HistoryTracker();
    h.open("a", "");
    h.record({
      fileId: "a",
      changes: [{ offset: 0, length: 0, text: "a" }],
      afterText: "a",
      timestamp: 1,
    });
    h.switchActiveFile();
    h.record({
      fileId: "a",
      changes: [{ offset: 1, length: 0, text: "b" }],
      afterText: "ab",
      timestamp: 2,
    });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ beforeText: "", afterText: "a" }),
      expect.objectContaining({ beforeText: "a", afterText: "ab" }),
    ]);
  });
});

describe("invalid and empty events", () => {
  it.each(
    [
      [{ offset: -1, length: 0, text: "x" }],
      [{ offset: 0.5, length: 0, text: "x" }],
      [{ offset: 0, length: -1, text: "x" }],
      [{ offset: 0, length: 0.5, text: "x" }],
      [{ offset: 1, length: 2, text: "x" }],
      [
        { offset: 0, length: 2, text: "x" },
        { offset: 1, length: 1, text: "y" },
      ],
    ].map((changes) => [changes]),
  )("resynchronizes after invalid ranges %#", (changes) => {
    const h = new HistoryTracker();
    h.open("a", "ab");
    h.record({ fileId: "a", changes, afterText: "external" });
    h.record({
      fileId: "a",
      changes: [{ offset: 8, length: 0, text: "!" }],
      afterText: "external!",
    });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ beforeText: "external", afterText: "external!" }),
    ]);
  });

  it("uses an unobserved event as a baseline and ignores no-op events", () => {
    const h = new HistoryTracker({ maxRecords: NaN, maxCharacters: Infinity });
    h.record({ fileId: "a", changes: [], afterText: "x" });
    h.record({ fileId: "a", changes: [], afterText: "x", selection: true });
    expect(h.getRecords()).toEqual([]);
    h.record({ fileId: "a", changes: [{ offset: 1, length: 0, text: "y" }], afterText: "xy" });
    expect(h.getRecords()).toEqual([expect.objectContaining({ beforeText: "x", afterText: "xy" })]);
  });
});

describe("assistant receipts", () => {
  it("classifies a delayed provisional edit without disturbing later typing or snapshots", () => {
    const h = new HistoryTracker();
    h.open("a", "");
    h.record({
      fileId: "a",
      changes: [{ offset: 0, length: 0, text: "a" }],
      afterText: "a",
      timestamp: 1,
    });
    const receipt = h.record({
      fileId: "a",
      changes: [{ offset: 1, length: 0, text: "b" }],
      afterText: "ab",
      timestamp: 2,
      provisional: true,
    });
    h.record({
      fileId: "a",
      changes: [{ offset: 2, length: 0, text: "c" }],
      afterText: "abc",
      timestamp: 3,
    });
    expect(h.getRecords().map((r) => r.kind)).toEqual(["insertion", "insertion", "insertion"]);
    expect(receipt).toBeDefined();
    expect(h.classifyAssistant(receipt!)).toBe(true);
    expect(h.classifyAssistant(receipt!)).toBe(true);
    h.record({
      fileId: "a",
      changes: [{ offset: 3, length: 0, text: "d" }],
      afterText: "abcd",
      timestamp: 4,
    });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ kind: "insertion", beforeText: "", afterText: "a" }),
      expect.objectContaining({ kind: "assistant", beforeText: "a", afterText: "ab" }),
      expect.objectContaining({ kind: "insertion", beforeText: "ab", afterText: "abcd" }),
    ]);
  });

  it("invalidates coalesced receipts and rejects non-provisional, foreign and missing receipts", () => {
    const h = new HistoryTracker();
    const other = new HistoryTracker();
    h.open("a", "");
    other.open("a", "");
    const first = h.record({
      fileId: "a",
      changes: [{ offset: 0, length: 0, text: "a" }],
      afterText: "a",
      timestamp: 1,
    });
    const aggregate = h.record({
      fileId: "a",
      changes: [{ offset: 1, length: 0, text: "b" }],
      afterText: "ab",
      timestamp: 2,
    });
    const foreign = other.record({
      fileId: "a",
      changes: [{ offset: 0, length: 0, text: "x" }],
      afterText: "x",
      provisional: true,
    });
    const missing = h.record({ fileId: "a", changes: [], afterText: "ab" });
    expect(first).toBeDefined();
    expect(aggregate).toBeDefined();
    expect(aggregate).not.toBe(first);
    expect(h.classifyAssistant(first!)).toBe(false);
    expect(h.classifyAssistant(aggregate!)).toBe(false);
    expect(h.classifyAssistant(foreign!)).toBe(false);
    expect(h.classifyAssistant(missing!)).toBe(false);
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ kind: "insertion", beforeText: "", afterText: "ab" }),
    ]);
  });

  it("rejects evicted and invalidated receipts, and does not issue one for ignored events", () => {
    const h = new HistoryTracker({ maxRecords: 1 });
    h.open("a", "");
    const evicted = h.record({
      fileId: "a",
      changes: [{ offset: 0, length: 0, text: "a" }],
      afterText: "a",
      provisional: true,
    });
    const stale = h.record({
      fileId: "a",
      changes: [{ offset: 1, length: 0, text: "b" }],
      afterText: "ab",
      provisional: true,
    });
    expect(h.classifyAssistant(evicted!)).toBe(false);
    h.close("a");
    h.open("a", "external");
    expect(h.classifyAssistant(stale!)).toBe(false);
    expect(
      h.record({ fileId: "a", changes: [], afterText: "external", provisional: true }),
    ).toBeUndefined();
    expect(h.getRecords()).toEqual([]);
  });

  it.each(["undo", "redo"] as const)("does not reclassify provisional %s", (origin) => {
    const h = new HistoryTracker();
    h.open("a", "a");
    const receipt = h.record({
      fileId: "a",
      changes: [{ offset: 0, length: 1, text: "b" }],
      afterText: "b",
      origin,
      provisional: true,
    });
    expect(receipt).toBeDefined();
    expect(h.classifyAssistant(receipt!)).toBe(false);
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ kind: origin, beforeText: "a", afterText: "b" }),
    ]);
  });
});

it("invalidates a receipt on close even when identical reopen retains history", () => {
  const h = new HistoryTracker();
  h.open("a", "");
  const receipt = h.record({
    fileId: "a",
    changes: [{ offset: 0, length: 0, text: "x" }],
    afterText: "x",
    provisional: true,
  });
  h.close("a");
  h.open("a", "x");
  expect(h.classifyAssistant(receipt!)).toBe(false);
  expect(h.getRecords()).toEqual([
    expect.objectContaining({ kind: "insertion", beforeText: "", afterText: "x" }),
  ]);
});

describe("purging a file", () => {
  it("preserves a pending receipt when an allowed file is reopened at its current snapshot", () => {
    const h = new HistoryTracker();
    h.open("excluded", "");
    h.open("allowed", "");
    const excluded = h.record({
      fileId: "excluded",
      changes: [{ offset: 0, length: 0, text: "x" }],
      afterText: "x",
      provisional: true,
    });
    const allowed = h.record({
      fileId: "allowed",
      changes: [{ offset: 0, length: 0, text: "y" }],
      afterText: "y",
      provisional: true,
    });
    h.purge("excluded");
    h.open("allowed", "y");

    expect(h.classifyAssistant(excluded!)).toBe(false);
    expect(h.classifyAssistant(allowed!)).toBe(true);
    expect(h.getRecords()).toEqual([
      expect.objectContaining({
        fileId: "allowed",
        kind: "assistant",
        beforeText: "",
        afterText: "y",
      }),
    ]);
  });

  it("removes its history and receipts, and reopening starts from a fresh baseline", () => {
    const h = new HistoryTracker();
    h.open("a", "old");
    h.open("b", "other");
    const a = h.record({
      fileId: "a",
      changes: [{ offset: 3, length: 0, text: "!" }],
      afterText: "old!",
      provisional: true,
    });
    const b = h.record({
      fileId: "b",
      changes: [{ offset: 5, length: 0, text: "!" }],
      afterText: "other!",
      provisional: true,
    });
    h.purge("a");
    h.purge("a");
    expect(h.classifyAssistant(a!)).toBe(false);
    expect(h.classifyAssistant(b!)).toBe(true);
    h.open("a", "fresh");
    h.record({ fileId: "a", changes: [{ offset: 5, length: 0, text: "!" }], afterText: "fresh!" });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({
        fileId: "b",
        kind: "assistant",
        beforeText: "other",
        afterText: "other!",
      }),
      expect.objectContaining({ fileId: "a", beforeText: "fresh", afterText: "fresh!" }),
    ]);
  });

  it("discards the baseline so an event before reopening only establishes a new one", () => {
    const h = new HistoryTracker();
    h.open("a", "old");
    h.purge("a");
    expect(
      h.record({ fileId: "a", changes: [{ offset: 3, length: 0, text: "!" }], afterText: "old!" }),
    ).toBeUndefined();
    h.record({ fileId: "a", changes: [{ offset: 4, length: 0, text: "?" }], afterText: "old!?" });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ beforeText: "old!", afterText: "old!?" }),
    ]);
  });

  it("preserves another file's active typing burst while ordinary close retains history", () => {
    const h = new HistoryTracker();
    h.open("a", "");
    h.open("b", "");
    h.record({ fileId: "a", changes: [{ offset: 0, length: 0, text: "a" }], afterText: "a" });
    h.close("a");
    expect(h.getRecords()).toEqual([expect.objectContaining({ fileId: "a", afterText: "a" })]);
    h.record({
      fileId: "b",
      changes: [{ offset: 0, length: 0, text: "b" }],
      afterText: "b",
      timestamp: 1,
    });
    h.purge("a");
    h.record({
      fileId: "b",
      changes: [{ offset: 1, length: 0, text: "c" }],
      afterText: "bc",
      timestamp: 2,
    });
    expect(h.getRecords()).toEqual([
      expect.objectContaining({ fileId: "b", beforeText: "", afterText: "bc" }),
    ]);
  });
});

it("purges a file with a pending typing burst before starting fresh", () => {
  const h = new HistoryTracker();
  h.open("a", "");
  h.record({
    fileId: "a",
    changes: [{ offset: 0, length: 0, text: "old" }],
    afterText: "old",
    timestamp: 1,
  });
  h.purge("a");
  h.open("a", "new");
  h.record({
    fileId: "a",
    changes: [{ offset: 3, length: 0, text: "!" }],
    afterText: "new!",
    timestamp: 2,
  });
  expect(h.getRecords()).toEqual([
    expect.objectContaining({ fileId: "a", beforeText: "new", afterText: "new!" }),
  ]);
});
