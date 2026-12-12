import type * as VSCode from "vscode";
import {
  collectShortlistCandidates,
  maxShortlistCandidates,
  type ShortlistCandidate,
} from "../completion/shortlist";

const pendingLookups = new WeakSet<VSCode.TextDocument>();

export async function lookupIntelliSense(
  commands: Pick<typeof VSCode.commands, "executeCommand">,
  document: VSCode.TextDocument,
  cursor: number,
  signal: AbortSignal,
): Promise<ShortlistCandidate[]> {
  if (signal.aborted || pendingLookups.has(document)) return [];
  const position = document.positionAt(cursor);
  const requestNativeItems = async () => {
    pendingLookups.add(document);
    try {
      // Providers can defer additional edits to resolution. Inspect only the
      // leading items we ask VS Code to resolve.
      return await commands.executeCommand<VSCode.CompletionList>(
        "vscode.executeCompletionItemProvider",
        document.uri,
        position,
        undefined,
        maxShortlistCandidates,
      );
    } finally {
      // The public command has no cancellation argument. Retain the reservation
      // until the native work actually settles, even if the caller moved on.
      pendingLookups.delete(document);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel!: () => void;
  try {
    const stopped = new Promise<undefined>((resolve) => {
      cancel = () => resolve(undefined);
      timer = setTimeout(cancel, 250);
      signal.addEventListener("abort", cancel, { once: true });
    });
    const list = await Promise.race([stopped, requestNativeItems()]);
    if (signal.aborted || !Array.isArray(list?.items)) return [];
    return collectShortlistCandidates(
      list.items,
      document.lineAt(position.line).text,
      position,
      document.getWordRangeAtPosition(position),
    );
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}
