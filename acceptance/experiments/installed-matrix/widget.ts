const PREFIX = "// MATRIX_WIDGET_CONTROLLED_V1\n";
import type * as VSCode from "vscode";

export const install = (
  vscode: typeof VSCode,
  current: { scenario: string; allowed: Set<string> },
  record: (name: string, details: Record<string, unknown>) => void,
) => {
  const enabled = (document: VSCode.TextDocument) =>
    current.scenario === "widgetMultiline" &&
    current.allowed.has(document.uri.toString()) &&
    document.getText().startsWith(PREFIX) &&
    vscode.workspace.getConfiguration("nextEditInstalledMatrix").inspect("disposableProfile")
      ?.globalValue === true;
  const edit = (document: VSCode.TextDocument, value: VSCode.InlineCompletionItem) => ({
    start: document.offsetAt(value.range!.start),
    end: document.offsetAt(value.range!.end),
    text: typeof value.insertText === "string" ? value.insertText : value.insertText.value,
  });
  const completion = vscode.languages.registerCompletionItemProvider(
    { scheme: "file", language: "typescript" },
    {
      provideCompletionItems(document, position) {
        if (!enabled(document)) return undefined;
        const start = document.offsetAt(position);
        const prefix = document
          .getText()
          .slice(0, start)
          .match(/(?:fet|fetc|fetch)$/)?.[0];
        if (!prefix) return undefined;
        const range = new vscode.Range(document.positionAt(start - prefix.length), position);
        return (
          [
            ["MATRIX fetch", "fetch", "0", true],
            ["MATRIX fetch call", 'fetch("/api")', "1", false],
          ] as [string, string, string, boolean][]
        ).map(([label, insertText, sortText, preselect]) => {
          const item = new vscode.CompletionItem(label);
          Object.assign(item, { insertText, filterText: "fetch", sortText, preselect, range });
          return item;
        });
      },
    },
  );
  const languages = Object.create(vscode.languages);
  Object.defineProperty(languages, "registerInlineCompletionItemProvider", {
    value: function (
      selector: VSCode.DocumentSelector,
      provider: VSCode.InlineCompletionItemProvider,
      ...rest: unknown[]
    ) {
      const wrapped = new Proxy(provider, {
        get(target, key) {
          if (key === "provideInlineCompletionItems")
            return function (
              document: VSCode.TextDocument,
              position: VSCode.Position,
              context: VSCode.InlineCompletionContext,
              token: VSCode.CancellationToken,
            ) {
              if (!enabled(document))
                return target.provideInlineCompletionItems.call(
                  target,
                  document,
                  position,
                  context,
                  token,
                );
              const documentVersion = document.version;
              const cursor = document.offsetAt(position);
              const selected = context.selectedCompletionInfo;
              const selectedCompletion = selected
                ? {
                    start: document.offsetAt(selected.range.start),
                    end: document.offsetAt(selected.range.end),
                    text: selected.text,
                  }
                : null;
              const capture = (
                result:
                  | VSCode.InlineCompletionItem[]
                  | VSCode.InlineCompletionList
                  | null
                  | undefined,
              ) => {
                try {
                  if (enabled(document)) {
                    const items = Array.isArray(result) ? result : (result?.items ?? []);
                    record("widgetInlineReceipt", {
                      documentVersion,
                      cursor,
                      selectedCompletion,
                      returnedInlineEdits: items.map((item) => edit(document, item)),
                      sameVersion: document.version === documentVersion,
                    });
                  }
                } catch {
                  // Receipt collection must never change native provider behavior.
                }
                return result;
              };
              const result = target.provideInlineCompletionItems.call(
                target,
                document,
                position,
                context,
                token,
              );
              return result && "then" in result ? result.then(capture) : capture(result);
            };
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return Reflect.apply(
        vscode.languages.registerInlineCompletionItemProvider,
        vscode.languages,
        [selector, wrapped, ...rest],
      );
    },
  });
  const api = Object.create(vscode);
  Object.defineProperty(api, "languages", { value: languages });
  return { api, dispose: () => completion.dispose() };
};
