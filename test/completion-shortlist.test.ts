import type { CompletionItem, Position, Range, SnippetString } from "vscode";
import { describe, expect, it } from "vite-plus/test";
import { collectShortlistCandidates } from "../src/completion/shortlist";
import fixture from "./fixtures/shortlist/typescript.json";

function position(character: number, line = 0): Position {
  return { line, character } as Position;
}

function range(start: number, end: number): Range {
  return { start: position(start), end: position(end) } as Range;
}

describe("collectShortlistCandidates", () => {
  const line = fixture.receiver + fixture.typedPrefix;
  const lineWithSuffix = line + fixture.suffix;
  const start = fixture.receiver.length;
  const end = line.length;
  const cursor = position(end);
  const member = range(start, end);
  const expectedMember = { text: fixture.member, insertion: fixture.memberInsertion };
  const expectedAlternative = {
    text: fixture.alternative,
    insertion: fixture.alternativeInsertion,
  };

  it("translates native item text to cursor insertions without sending details", () => {
    expect(
      collectShortlistCandidates(
        [
          {
            label: { label: "display name", description: "source detail" },
            insertText: fixture.member,
            documentation: "private declaration information",
            detail: "some source text",
            range: member,
          },
          { label: { label: fixture.member } },
          { label: fixture.alternative },
        ],
        lineWithSuffix,
        cursor,
        member,
      ),
    ).toEqual([expectedMember, expectedAlternative]);
  });

  it("accepts dual ranges that both preserve source after the cursor", () => {
    expect(
      collectShortlistCandidates(
        [{ label: fixture.member, range: { inserting: member, replacing: member } }],
        lineWithSuffix,
        cursor,
      ),
    ).toEqual([expectedMember]);
  });

  it("can use a range-less insertion where there is no typed word", () => {
    expect(
      collectShortlistCandidates([{ label: fixture.member }], fixture.receiver, position(start)),
    ).toEqual([{ text: fixture.member, insertion: fixture.member }]);
  });

  describe("native TypeScript member items with an acceptance command", () => {
    const command = {
      title: "TypeScript completion",
      command: "_typescript.applyCompletionCommand",
    };
    const memberItem: CompletionItem = {
      label: fixture.member,
      insertText: fixture.member,
      kind: 1,
      command,
    };

    it.each([
      [fixture.receivers[0], fixture.member, 1],
      [fixture.receivers[1], fixture.member, 2],
      [fixture.receivers[2], { label: fixture.member, detail: "detail" }, 4],
      [fixture.receivers[3], { label: fixture.member, description: "" }, 9],
    ] as const)("uses only literal insertion text after %s", (receiver, label, kind) => {
      const source = receiver + fixture.typedPrefix;
      const target = position(source.length);
      const memberRange = range(receiver.length, target.character);
      expect(
        collectShortlistCandidates(
          [
            {
              ...memberItem,
              label,
              kind,
              range: { inserting: memberRange, replacing: memberRange },
            },
          ],
          source,
          target,
        ),
      ).toEqual([expectedMember]);
    });

    it.each<[string, string, Partial<CompletionItem>]>([
      ["missing explicit range", fixture.receiver, { range: undefined }],
      ["unknown kind", fixture.receiver, { kind: undefined }],
      ["non-member kind", fixture.receiver, { kind: 5 }],
      [
        "external source description",
        fixture.receiver,
        { label: { label: fixture.member, description: "module" } },
      ],
      ["multi-token insertion", fixture.receiver, { insertText: fixture.memberCall }],
      ["unqualified word", fixture.unqualifiedPrefix, {}],
      ["custom command", fixture.receiver, { command: { ...command, command: "fixture.apply" } }],
      [
        "additional edits",
        fixture.receiver,
        {
          additionalTextEdits: [{ range: range(0, 0), newText: fixture.additionalEdit }],
        },
      ],
    ])("filters command-bearing items with %s", (_name, prefix, extra) => {
      const source = prefix + fixture.typedPrefix;
      const target = position(source.length);
      const memberRange = range(prefix.length, target.character);
      expect(
        collectShortlistCandidates(
          [{ ...memberItem, range: memberRange, ...extra }],
          source,
          target,
          memberRange,
        ),
      ).toEqual([]);
    });
  });

  it.each<[string, CompletionItem]>([
    ["a changed typed prefix", { label: fixture.differentMember, range: member }],
    ["an already complete word", { label: fixture.typedPrefix, range: member }],
    ["a range ending before the cursor", { label: fixture.member, range: range(start, end - 1) }],
    [
      "a range that would delete existing suffix text",
      { label: fixture.member, range: range(start, end + 1) },
    ],
    [
      "a dual range that could remove the suffix",
      { label: fixture.member, range: { inserting: member, replacing: range(start, end + 1) } },
    ],
    [
      "a dual range that replaces a different prefix",
      { label: fixture.member, range: { inserting: member, replacing: range(start - 1, end) } },
    ],
    [
      "a range starting after the cursor",
      { label: fixture.member, range: range(end + 1, end + 1) },
    ],
    [
      "a range on another line",
      {
        label: fixture.member,
        range: { start: position(start, 1), end: position(end, 1) } as Range,
      },
    ],
    [
      "a multiline range",
      { label: fixture.member, range: { start: position(start), end: position(end, 1) } as Range },
    ],
    [
      "a range beyond the preceding line boundary",
      { label: fixture.member, range: range(-1, end) },
    ],
    ["a non-integer position", { label: fixture.member, range: range(start + 0.5, end) }],
    [
      "a snippet",
      { label: fixture.member, insertText: { value: fixture.snippet } as SnippetString },
    ],
    [
      "a snippet kind with plain insertion text",
      { label: fixture.member, kind: 14, insertText: fixture.memberCall },
    ],
    ["a snippet kind with implicit insertion text", { label: fixture.member, kind: 14 }],
    ["a command", { label: fixture.member, command: { title: "Apply", command: "fixture.apply" } }],
    ["a deprecated item", { label: fixture.member, tags: [1] }],
    [
      "legacy replacement text",
      { label: fixture.member, textEdit: { range: member, newText: fixture.member } },
    ],
    [
      "an additional edit",
      { label: fixture.member, additionalTextEdits: [{ range: member, newText: fixture.member }] },
    ],
    ["control characters", { label: fixture.member, insertText: fixture.member + "\u0007" }],
    ["multiline text", { label: fixture.member, insertText: fixture.multiline }],
    ["whitespace", { label: fixture.member, insertText: " " }],
    ["an empty insertion", { label: fixture.member, insertText: "" }],
    ["oversized text", { label: fixture.member, insertText: fixture.typedPrefix.padEnd(129, "x") }],
  ])("ignores %s without dropping eligible siblings", (_label, item) => {
    expect(
      collectShortlistCandidates(
        [item, { label: fixture.alternative }],
        lineWithSuffix,
        cursor,
        member,
      ),
    ).toEqual([expectedAlternative]);
  });

  it("keeps the first 24 unique eligible continuations in provider order", () => {
    const labels = Array.from({ length: 26 }, (_, index) => `candidate${index}`);
    const items = labels.map((label) => ({ label }));
    expect(collectShortlistCandidates(items, fixture.receiver, position(start))).toEqual(
      labels.slice(0, 24).map((text) => ({ text, insertion: text })),
    );
  });

  it("does not admit items outside the first 24 native items, even when earlier items are filtered", () => {
    const ignored = { label: fixture.differentMember, range: member };
    const items = [
      ...Array<CompletionItem>(23).fill(ignored),
      { label: fixture.member },
      { label: fixture.alternative },
    ];
    expect(collectShortlistCandidates(items, line, cursor, member)).toEqual([expectedMember]);
  });

  it("discards malformed native items alongside a plain, actionable insertion", () => {
    const incomplete = [
      undefined,
      { label: null },
      { label: fixture.member, range: { replacing: member, inserting: undefined } },
      { label: fixture.member, range: { replacing: undefined, inserting: member } },
    ] as unknown as CompletionItem[];
    expect(
      collectShortlistCandidates(
        [...incomplete, { label: fixture.alternative, tags: [], additionalTextEdits: [] }],
        line,
        cursor,
        member,
      ),
    ).toEqual([expectedAlternative]);
  });
});
