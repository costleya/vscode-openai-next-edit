import assert from "node:assert/strict";
import type * as VSCode from "vscode";
import { install } from "./widget";
import { registerInlinePresentation } from "../../../src/presentation/inline/index";
import { reuseCompletion } from "../../../src/reuse/index";

type MockRange = { start: number; end: number };
type MockInlineItem = { range: MockRange; insertText: string };
type MockDocument = {
  uri: { toString(): string };
  version: number;
  getText(): string;
  offsetAt(position: number): number;
  positionAt(offset: number): number;
};
type MockCompletionProvider = {
  provideCompletionItems(
    document: MockDocument,
    position: number,
  ): { insertText: string; range: MockRange }[] | undefined;
};
type MockInlineProvider = {
  provideInlineCompletionItems(
    document: MockDocument,
    position: number,
    context: { selectedCompletionInfo?: { range: MockRange; text: string } },
    token: { isCancellationRequested: boolean },
  ): MockInlineItem[] | undefined;
  handleDidShowCompletionItem?(...args: unknown[]): void;
};

(async () => {
  const initial = "// MATRIX_WIDGET_CONTROLLED_V1\nfunction example() {\n    fet\n}\n";
  const insertion = 'ch("/api");\n    return true;';
  const final =
    '// MATRIX_WIDGET_CONTROLLED_V1\nfunction example() {\n    fetch("/api");\n    return true;\n}\n';
  assert.equal(initial.length, 62);
  assert.equal(final.length, 90);
  assert.equal(59 + insertion.length, 87);
  const uri = {
    scheme: "file",
    fsPath: "/fixture/widget.ts",
    toString: () => "file:///fixture/widget.ts",
  };
  const document = {
    uri,
    version: 1,
    getText: () => initial,
    offsetAt: (p: number) => p,
    positionAt: (p: number) => p,
  };
  const snapshot = {
    uri: uri.toString(),
    editor: 1,
    version: 1,
    text: initial,
    languageId: "typescript",
    cursor: 59,
    selection: { start: 59, end: 59 },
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
  const registrations: { selector: unknown; provider: unknown; rest: unknown[] }[] = [];
  let optedIn = true;
  const vscode = {
    Range: class {
      constructor(
        readonly start: number,
        readonly end: number,
      ) {}
    },
    CompletionItem: class {
      constructor(readonly label: string) {}
    },
    workspace: { getConfiguration: () => ({ inspect: () => ({ globalValue: optedIn }) }) },
    languages: {
      registerInlineCompletionItemProvider(
        selector: unknown,
        provider: unknown,
        ...rest: unknown[]
      ) {
        registrations.push({ selector, provider, rest });
        return { dispose() {} };
      },
      registerCompletionItemProvider(selector: unknown, provider: unknown, ...rest: unknown[]) {
        registrations.push({ selector, provider, rest });
        return { dispose() {} };
      },
    },
  };
  const events: { name: string; [key: string]: unknown }[] = [];
  const current = { scenario: "widgetMultiline", allowed: new Set([uri.toString()]) };
  const fixture = install(
    vscode as unknown as typeof VSCode,
    current,
    (name: string, details: Record<string, unknown>) => events.push({ name, ...details }),
  );
  let nativeProvider: MockInlineProvider | undefined;
  const presentation = registerInlinePresentation({
    activeEditor: () => ({ document, id: 1 }),
    register(
      callback: (
        doc: MockDocument,
        position: number,
        token: { isCancellationRequested: boolean },
        selected?: { range: MockRange; text: string },
      ) => MockInlineItem[],
    ) {
      const provider: MockInlineProvider = {
        provideInlineCompletionItems(doc, position, context, token) {
          const selected = context.selectedCompletionInfo && {
            range: {
              start: doc.offsetAt(context.selectedCompletionInfo.range.start),
              end: doc.offsetAt(context.selectedCompletionInfo.range.end),
            },
            text: context.selectedCompletionInfo.text,
          };
          return callback(doc, position, token, selected);
        },
      };
      fixture.api.languages.registerInlineCompletionItemProvider({ scheme: "file" }, provider);
      nativeProvider = registrations.at(-1)!.provider as MockInlineProvider;
      return { dispose() {} };
    },
    range: (start: number, end: number) => ({ start, end }),
    show() {},
    hide() {},
  });
  const edit = { start: 59, end: 59, text: insertion };
  presentation.present(edit, snapshot);
  const token = { isCancellationRequested: false };
  const completionProvider = registrations[0]!.provider as MockCompletionProvider;
  const prefixes: readonly [string, number][] = [
    ["fet", 59],
    ["fetc", 60],
    ["fetch", 61],
  ];
  for (const [prefix, cursor] of prefixes) {
    const text = initial.slice(0, 56) + prefix + initial.slice(59);
    document.getText = () => text;
    const choices = completionProvider.provideCompletionItems(document, cursor);
    assert.ok(choices);
    assert.deepEqual(
      choices.map((choice) => choice.insertText),
      ["fetch", 'fetch("/api")'],
    );
    assert.deepEqual(
      choices.map((choice) => [choice.range.start, choice.range.end]),
      [
        [56, cursor],
        [56, cursor],
      ],
    );
  }
  document.getText = () => initial;
  const request = (
    position: number,
    selectedCompletionInfo?: { range: MockRange; text: string },
  ) => {
    if (!nativeProvider) throw new Error("Native inline provider was not registered");
    return nativeProvider.provideInlineCompletionItems(
      document,
      position,
      { selectedCompletionInfo },
      token,
    );
  };
  const apply = (text: string, item: MockInlineItem) =>
    text.slice(0, item.range.start) + item.insertText + text.slice(item.range.end);
  for (const selectedText of ["fetch", 'fetch("/api")']) {
    const items = await request(59, { range: { start: 56, end: 59 }, text: selectedText });
    assert.deepEqual(items, [
      { range: { start: 56, end: 59 }, insertText: 'fetch("/api");\n    return true;' },
    ]);
    assert.equal(apply(initial, items[0]), final);
  }
  const closed = await request(59);
  assert.deepEqual(closed, [{ range: { start: 59, end: 59 }, insertText: insertion }]);
  assert.equal(apply(initial, closed[0]), final);
  const typed = initial.slice(0, 59) + "ch" + initial.slice(59);
  const next = {
    ...snapshot,
    version: 2,
    text: typed,
    cursor: 61,
    selection: { start: 61, end: 61 },
  };
  const reused = reuseCompletion({ snapshot, edit }, next, [{ start: 59, end: 59, text: "ch" }]);
  assert.equal(reused?.kind, "remainder");
  assert.equal(reused.candidate.edit.text, '("/api");\n    return true;');
  document.version = 2;
  document.getText = () => typed;
  presentation.present(reused.candidate.edit, next);
  const items = await request(61, { range: { start: 56, end: 61 }, text: "fetch" });
  assert.deepEqual(items, [
    { range: { start: 56, end: 61 }, insertText: 'fetch("/api");\n    return true;' },
  ]);
  assert.equal(apply(typed, items[0]), final);
  const receipts = events.filter((event) => event.name === "widgetInlineReceipt");
  assert.deepEqual(
    receipts.map((event) => event.selectedCompletion),
    [
      { start: 56, end: 59, text: "fetch" },
      { start: 56, end: 59, text: 'fetch("/api")' },
      null,
      { start: 56, end: 61, text: "fetch" },
    ],
  );
  assert.deepEqual(
    receipts.map((event) => event.returnedInlineEdits),
    [
      [{ start: 56, end: 59, text: 'fetch("/api");\n    return true;' }],
      [{ start: 56, end: 59, text: 'fetch("/api");\n    return true;' }],
      [{ start: 59, end: 59, text: insertion }],
      [{ start: 56, end: 61, text: 'fetch("/api");\n    return true;' }],
    ],
  );
  assert.ok(receipts.every((event) => event.sameVersion));
  let calls = 0;
  let lifecycleCalled = false;
  let lifecycleArgs;
  const sentinelItems = [{ range: { start: 0, end: 0 }, insertText: "same" }];
  const original: MockInlineProvider = {
    provideInlineCompletionItems() {
      calls++;
      assert.equal(this, original);
      return sentinelItems;
    },
    handleDidShowCompletionItem(...args: unknown[]) {
      assert.equal(this, original);
      lifecycleCalled = true;
      lifecycleArgs = args;
    },
  };
  const nativeMetadata = { source: "controlled-widget-check" };
  const registerInlineProvider = fixture.api.languages
    .registerInlineCompletionItemProvider as unknown as (...args: unknown[]) => unknown;
  registerInlineProvider.call(fixture.api.languages, {}, original, nativeMetadata);
  const wrapped = registrations.at(-1)!.provider as MockInlineProvider;
  assert.deepEqual(registrations.at(-1)!.rest, [nativeMetadata]);
  const lifecycleItem = {};
  if (!wrapped.handleDidShowCompletionItem)
    throw new Error("Wrapped provider lost its lifecycle method");
  wrapped.handleDidShowCompletionItem(lifecycleItem, token);
  assert.equal(lifecycleCalled, true);
  assert.deepEqual(lifecycleArgs, [lifecycleItem, token]);
  assert.equal(wrapped.provideInlineCompletionItems(document, 61, {}, token), sentinelItems);
  assert.equal(sentinelItems[0].insertText, "same");
  const count = events.length;
  for (const disable of [
    () => {
      optedIn = false;
    },
    () => {
      current.scenario = "other";
    },
    () => {
      current.allowed.clear();
    },
    () => {
      document.getText = () => "uncontrolled";
    },
  ]) {
    disable();
    assert.equal(wrapped.provideInlineCompletionItems(document, 61, {}, token), sentinelItems);
    assert.equal(completionProvider.provideCompletionItems(document, 61), undefined);
    assert.equal(events.length, count);
    optedIn = true;
    current.scenario = "widgetMultiline";
    current.allowed.add(uri.toString());
    document.getText = () => typed;
  }
  assert.equal(calls, 5);
  presentation.dispose();
  fixture.dispose();
  process.stdout.write("widgetMultiline: native adapter and reuse\n");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
