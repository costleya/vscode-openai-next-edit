import type { HistoryRecord } from "../history";
import type { TextRange } from "../context";

export type EditIntent = "continuation" | "next-edit";

export interface IntentInput {
  readonly fileId: string;
  readonly text: string;
  readonly selection: { readonly anchor: number; readonly active: number };
  readonly history: readonly HistoryRecord[];
  readonly automatic?: boolean;
  /** A single insertion whose caret placement is still being handled by the editor. */
  readonly insertedSpan?: Readonly<TextRange>;
}

const expressionEnd = /^(?:[)}\]]\s*)*;?$/;
const memberExpression =
  /^\s*[$_\p{ID_Start}][$\p{ID_Continue}]*(?:\.[$_\p{ID_Start}][$\p{ID_Continue}]*)+$/u;
const identifierCharacters = /^[$\p{ID_Continue}]+$/u;
const memberSuffix = /^[$\p{ID_Continue}]+(?:\.[$\p{ID_Continue}]+)*$/u;

function hasOtherIdentifierUse(text: string, identifier: string, ownStart: number): boolean {
  const escaped = identifier.replace(/[$]/g, "\\$");
  const pattern = new RegExp(`(?<![$\\p{ID_Continue}])${escaped}(?![$\\p{ID_Continue}])`, "gu");
  const first = pattern.exec(text);
  return first !== null && (first.index !== ownStart || pattern.test(text));
}

/** Choose a request type using the current cursor context and recent edits. */
export function chooseIntent(input: IntentInput): EditIntent {
  const { text, selection } = input;
  if (selection.anchor !== selection.active) return "next-edit";

  const cursor = Math.max(0, Math.min(text.length, selection.active));
  if (input.insertedSpan && input.insertedSpan.start < cursor && cursor < input.insertedSpan.end)
    return "continuation";
  const lineStart = cursor === 0 ? 0 : text.lastIndexOf("\n", cursor - 1) + 1;
  const lineEnd = text.indexOf("\n", cursor);
  const beforeCursor = text.slice(lineStart, cursor);
  const afterCursor = text.slice(cursor, lineEnd < 0 ? text.length : lineEnd);
  const recent = input.history.findLast((record) => record.fileId === input.fileId);

  // Empty lines and empty bodies are places to write, even after an undo or deletion.
  if (
    !`${beforeCursor}${afterCursor}`.trim() ||
    (/\{\s*$/.test(beforeCursor) && /^\s*\}/.test(afterCursor))
  ) {
    let delta = 0;
    const removedCode =
      recent?.afterText === text &&
      recent.changes.some((change) => {
        const offset = change.offset + delta;
        delta += change.insertedText.length - change.removedText.length;
        return (
          !!change.removedText.trim() &&
          offset >= lineStart &&
          offset <= (lineEnd < 0 ? text.length : lineEnd)
        );
      });
    if (removedCode) {
      const open = text.lastIndexOf("{", cursor);
      const close = text.indexOf("}", cursor);
      if (open < 0 || close < 0 || text.slice(open + 1, close).trim()) return "next-edit";
    }
    return "continuation";
  }

  if (!recent || recent.afterText !== text) {
    return /(?:[([{.,:=+\-*/]|\breturn)\s*$/.test(beforeCursor) ? "continuation" : "next-edit";
  }
  if (recent.changes.length !== 1) return "next-edit";
  const change = recent.changes[0]!;
  if (change.offset + change.insertedText.length !== cursor) return "next-edit";

  // A character extending an existing identifier is a local completion even
  // when the surrounding line would otherwise be routed as a next edit.
  if (
    input.automatic &&
    recent.kind === "insertion" &&
    !change.removedText &&
    Array.from(change.insertedText).length === 1 &&
    identifierCharacters.test(change.insertedText) &&
    !/^[$\p{ID_Continue}]/u.test(afterCursor) &&
    !/["'`]/.test(beforeCursor) &&
    !beforeCursor.includes("//") &&
    identifierCharacters.test(
      Array.from(recent.beforeText.slice(Math.max(lineStart, change.offset - 2), change.offset)).at(
        -1,
      ) ?? "",
    )
  ) {
    const previousIdentifier = recent.beforeText
      .slice(lineStart, change.offset)
      .match(/[$\p{ID_Continue}]+$/u)?.[0];
    if (
      previousIdentifier &&
      /^[$_\p{ID_Start}]/u.test(previousIdentifier) &&
      !hasOtherIdentifierUse(
        recent.beforeText,
        previousIdentifier,
        change.offset - previousIdentifier.length,
      )
    )
      return "continuation";
  }

  // Typing or backspacing a standalone member name can be split into several
  // history records. Continue the expression even if this edit has no dot.
  if (
    memberExpression.test(beforeCursor) &&
    expressionEnd.test(afterCursor.trim()) &&
    ((recent.kind === "insertion" && identifierCharacters.test(change.insertedText)) ||
      (recent.kind === "deletion" && memberSuffix.test(change.removedText)))
  )
    return "continuation";
  if (recent.kind !== "insertion") return "next-edit";

  const oldLineStart =
    change.offset === 0 ? 0 : recent.beforeText.lastIndexOf("\n", change.offset - 1) + 1;
  const oldLineEnd = recent.beforeText.indexOf("\n", change.offset);
  const oldLine = recent.beforeText.slice(
    oldLineStart,
    oldLineEnd < 0 ? recent.beforeText.length : oldLineEnd,
  );
  // Typing a new line or into an empty line is continuation, including a
  // coalesced burst that began with the enclosing declaration.
  if (!oldLine.trim()) return "continuation";

  const oldPrefix = recent.beforeText.slice(oldLineStart, change.offset);
  const oldSuffix = recent.beforeText.slice(change.offset, oldLineEnd < 0 ? undefined : oldLineEnd);
  const writingAtEnd = !oldSuffix.trim() || /^\s*[)\]}]/.test(oldSuffix);
  // Starting member access at the end of a declaration initializer is an
  // unfinished expression, even though the line contains a declaration.
  if (
    expressionEnd.test(oldSuffix.trim()) &&
    change.insertedText.endsWith(".") &&
    /(?:[\p{ID_Continue}$]|[)\]])\.$/u.test(beforeCursor)
  )
    return "continuation";
  const declaration =
    /\b(?:function|class|interface|type|const|let|var|def|fn)\b/.test(oldLine) ||
    /^\s*(?:async\s+)?[\w$]+\s*\([^)]*\)\s*(?::[^{}]+)?\s*\{/.test(oldLine);
  if (
    change.insertedText.includes("\n") &&
    (!declaration ||
      /[{};]\s*$/.test(oldPrefix) ||
      (/\b(?:const|let|var)\b/.test(oldLine) && /=/.test(oldPrefix) && !oldSuffix.trim()))
  )
    return "continuation";

  // Changes to existing declarations can require updates at their use sites.
  if (
    declaration &&
    !(/=\s*$/.test(oldPrefix) && writingAtEnd) &&
    !(
      /\b(?:const|let|var)\b/.test(oldLine) &&
      oldPrefix.includes("(") &&
      writingAtEnd &&
      /^[,.(]/.test(change.insertedText)
    )
  )
    return "next-edit";

  if (writingAtEnd && /(?:[([{.,:=+\-*/]|\breturn)\s*$/.test(oldPrefix)) return "continuation";

  // Typing within an unfinished expression is a continuation; completed edits
  // elsewhere retain next-edit behavior.
  if (writingAtEnd && /^[,.(]/.test(change.insertedText)) return "continuation";
  return "next-edit";
}
