import type { ForegroundEdit, ForegroundSnapshot } from "../lifecycle";

export type CompletedInsertion = Readonly<{
  snapshot: ForegroundSnapshot;
  edit: ForegroundEdit;
}>;

function eligible(snapshot: ForegroundSnapshot): boolean {
  return (
    snapshot.enabled &&
    snapshot.focused &&
    !snapshot.snoozed &&
    !snapshot.excluded &&
    !snapshot.readOnly &&
    snapshot.supported &&
    !snapshot.multilineSelection &&
    !snapshot.snippetActive &&
    !snapshot.tooLarge &&
    !snapshot.recentBulkEdit &&
    Number.isSafeInteger(snapshot.version) &&
    Number.isSafeInteger(snapshot.cursor) &&
    snapshot.cursor >= 0 &&
    snapshot.cursor <= snapshot.text.length &&
    snapshot.selection.start === snapshot.cursor &&
    snapshot.selection.end === snapshot.cursor
  );
}

function splitsPair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return (
    (before === 13 && after === 10) ||
    (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
  );
}

export function insertedAtCursor(
  previous: ForegroundSnapshot,
  next: ForegroundSnapshot,
  changes: readonly ForegroundEdit[],
): string | undefined {
  if (
    !eligible(previous) ||
    !eligible(next) ||
    previous.uri !== next.uri ||
    previous.editor !== next.editor ||
    previous.languageId !== next.languageId ||
    previous.configurationRevision !== next.configurationRevision ||
    previous.credentialRevision !== next.credentialRevision ||
    next.version !== previous.version + 1 ||
    changes.length !== 1
  )
    return undefined;

  const change = changes[0];
  if (
    !change ||
    change.start !== previous.cursor ||
    change.end !== previous.cursor ||
    typeof change.text !== "string" ||
    change.text.length === 0
  )
    return undefined;

  const cursor = previous.cursor + change.text.length;
  if (
    next.cursor !== cursor ||
    next.text.length !== previous.text.length + change.text.length ||
    !next.text.startsWith(previous.text.slice(0, previous.cursor)) ||
    !next.text.startsWith(change.text, previous.cursor) ||
    !next.text.endsWith(previous.text.slice(previous.cursor)) ||
    splitsPair(previous.text, previous.cursor) ||
    splitsPair(next.text, cursor)
  )
    return undefined;

  return change.text;
}

export function completionAfterTyping(
  edit: ForegroundEdit,
  previous: ForegroundSnapshot,
  next: ForegroundSnapshot,
  text: string,
): { kind: "remainder"; candidate: CompletedInsertion } | { kind: "consumed" } | undefined {
  if (
    edit.start !== previous.cursor ||
    edit.end !== previous.cursor ||
    typeof edit.text !== "string" ||
    !edit.text.startsWith(text) ||
    splitsPair(edit.text, text.length)
  )
    return undefined;
  if (text.length === edit.text.length) return { kind: "consumed" };
  return {
    kind: "remainder",
    candidate: {
      snapshot: next,
      edit: { ...edit, start: next.cursor, end: next.cursor, text: edit.text.slice(text.length) },
    },
  };
}

export function reuseCompletion(
  candidate: CompletedInsertion,
  next: ForegroundSnapshot,
  changes: readonly ForegroundEdit[],
): { kind: "remainder"; candidate: CompletedInsertion } | { kind: "consumed" } | undefined {
  const text = insertedAtCursor(candidate.snapshot, next, changes);
  return text === undefined
    ? undefined
    : completionAfterTyping(candidate.edit, candidate.snapshot, next, text);
}
