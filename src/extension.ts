import * as vscode from "vscode";

export interface FixtureSnapshot {
  uri: string;
  languageId: string;
  version: number;
  text: string;
  /** UTF-16 offset in text. */
  cursor: number;
}

export interface FixtureChange {
  uri: string;
  version: number;
  changes: { rangeOffset: number; rangeLength: number; text: string }[];
}

export interface FixtureResult {
  text: string;
  /** UTF-16 offsets in the captured document. */
  range: { start: number; end: number };
}

export function createFoundation(
  api: typeof vscode,
  request: (snapshot: FixtureSnapshot) => Promise<FixtureResult | undefined>,
  onChange: (change: FixtureChange) => void,
): vscode.Disposable {
  const provider = api.languages.registerInlineCompletionItemProvider(
    { pattern: "**" },
    {
      async provideInlineCompletionItems(document, position) {
        const version = document.version;
        const result = await request({
          uri: document.uri.toString(),
          languageId: document.languageId,
          version,
          text: document.getText(),
          cursor: document.offsetAt(position),
        });
        if (!result || document.version !== version) return [];
        return [
          new api.InlineCompletionItem(
            result.text,
            new api.Range(
              document.positionAt(result.range.start),
              document.positionAt(result.range.end),
            ),
          ),
        ];
      },
    },
  );
  const listener = api.workspace.onDidChangeTextDocument((event) => {
    onChange({
      uri: event.document.uri.toString(),
      version: event.document.version,
      changes: event.contentChanges.map(({ rangeOffset, rangeLength, text }) => ({
        rangeOffset,
        rangeLength,
        text,
      })),
    });
  });
  return api.Disposable.from(provider, listener);
}

let session: vscode.Disposable | undefined;

export function activate(context: vscode.ExtensionContext): void {
  session?.dispose();
  session = createFoundation(
    vscode,
    async () => undefined,
    () => {},
  );
  context.subscriptions.push(session);
}

export function deactivate(): void {
  session?.dispose();
  session = undefined;
}
