import type {
  CompletionItem,
  CompletionItemKind,
  CompletionItemTag,
  Position,
  Range,
} from "vscode";

export const maxShortlistCandidates = 24;
export const maxShortlistCandidateLength = 128;
// The collector also runs in replay without the vscode runtime module.
const snippetKind: CompletionItemKind.Snippet = 14;
const deprecatedTag: CompletionItemTag.Deprecated = 1;
const localMemberKinds: readonly CompletionItemKind[] = [1, 2, 4, 9]; // Method, Function, Field, Property

export type ShortlistCandidate = {
  /** Full IntelliSense insertion, including any fragment already in the editor. */
  text: string;
  /** The portion the FIM model must insert at the cursor. */
  insertion: string;
};

function validInsertionRange(range: Range, position: Position): boolean {
  return (
    range.start.line === position.line &&
    range.end.line === position.line &&
    Number.isInteger(range.start.character) &&
    range.start.character >= 0 &&
    range.start.character <= position.character &&
    range.end.character === position.character
  );
}

export function isPlainShortlistText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.length <= maxShortlistCandidateLength &&
    !!text.trim() &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)
  );
}

function isTypeScriptMemberWithCommand(
  item: CompletionItem,
  line: string,
  start: number,
  text: string,
): boolean {
  // The built-in provider attaches this acceptance wrapper even to ordinary
  // local members. Use only the eligible literal text and ignore the wrapper.
  return (
    item.command?.command === "_typescript.applyCompletionCommand" &&
    item.range !== undefined &&
    item.kind !== undefined &&
    localMemberKinds.includes(item.kind) &&
    (typeof item.label === "string" || !item.label.description) &&
    /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(text) &&
    /(?:[$\p{ID_Continue}]|[)\]])\??\.$/u.test(line.slice(0, start))
  );
}

export function collectShortlistCandidates(
  items: readonly CompletionItem[],
  line: string,
  position: Position,
  wordRange?: Range,
): ShortlistCandidate[] {
  const candidates: ShortlistCandidate[] = [];
  const seen = new Set<string>();
  for (const item of items.slice(0, maxShortlistCandidates)) {
    if (
      !item ||
      item.textEdit ||
      item.kind === snippetKind ||
      item.additionalTextEdits?.length ||
      item.tags?.includes(deprecatedTag)
    )
      continue;
    const text =
      item.insertText ?? (typeof item.label === "string" ? item.label : item.label?.label);
    if (!isPlainShortlistText(text)) continue;
    const range = item.range ?? wordRange;
    const replacing = range && "replacing" in range ? range.replacing : range;
    const inserting = range && "inserting" in range ? range.inserting : range;
    if (
      (range && (!replacing || !inserting)) ||
      (replacing && !validInsertionRange(replacing, position)) ||
      (inserting && !validInsertionRange(inserting, position)) ||
      replacing?.start.character !== inserting?.start.character
    )
      continue;
    const start = inserting?.start.character ?? position.character;
    if (item.command && !isTypeScriptMemberWithCommand(item, line, start, text)) continue;
    const fragment = line.slice(start, position.character);
    if (!text.startsWith(fragment)) continue;
    const insertion = text.slice(fragment.length);
    if (!isPlainShortlistText(insertion) || seen.has(insertion)) continue;
    seen.add(insertion);
    candidates.push({ text, insertion });
  }
  return candidates;
}

export function matchesShortlistPrefix(
  text: string,
  suffix: string,
  allowedPrefixes: readonly string[],
): boolean {
  return (
    allowedPrefixes.length === 0 ||
    allowedPrefixes.some((prefix) => {
      if (!text.startsWith(prefix)) return false;
      const next = text.length > prefix.length ? text.slice(prefix.length) : suffix;
      return !/[$\p{ID_Continue}]$/u.test(prefix) || !/^[$\p{ID_Continue}]/u.test(next);
    })
  );
}
