import type { ForegroundEdit, ForegroundSnapshot } from "../lifecycle";
import { splitsTextPair } from "../text-boundary";

export type CompletedInsertion = Readonly<{
  snapshot: ForegroundSnapshot;
  edit: ForegroundEdit;
}>;

// Match the session's bulk-edit threshold for retained local changes.
const MAX_LOCAL_DELETION = 1000;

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

function isLocalChange(
  previous: ForegroundSnapshot,
  next: ForegroundSnapshot,
  changes: readonly ForegroundEdit[],
): boolean {
  return (
    eligible(previous) &&
    eligible(next) &&
    previous.uri === next.uri &&
    previous.editor === next.editor &&
    previous.languageId === next.languageId &&
    previous.configurationRevision === next.configurationRevision &&
    previous.credentialRevision === next.credentialRevision &&
    next.version === previous.version + 1 &&
    changes.length === 1
  );
}

export function insertedAtCursor(
  previous: ForegroundSnapshot,
  next: ForegroundSnapshot,
  changes: readonly ForegroundEdit[],
): string | undefined {
  if (!isLocalChange(previous, next, changes)) return undefined;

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
    splitsTextPair(previous.text, previous.cursor) ||
    splitsTextPair(next.text, cursor)
  )
    return undefined;

  return change.text;
}

/** Verify one Backspace-like deletion without crossing a line or a UTF-16 boundary. */
export function deletedBeforeCursor(
  previous: ForegroundSnapshot,
  next: ForegroundSnapshot,
  changes: readonly ForegroundEdit[],
): boolean {
  const change = changes[0];
  if (
    !isLocalChange(previous, next, changes) ||
    !change ||
    !Number.isSafeInteger(change.start) ||
    change.start < 0 ||
    change.start >= previous.cursor ||
    previous.cursor - change.start > MAX_LOCAL_DELETION ||
    change.end !== previous.cursor ||
    change.text !== "" ||
    /[\r\n\u2028\u2029]/.test(previous.text.slice(change.start, change.end)) ||
    splitsTextPair(previous.text, change.start) ||
    splitsTextPair(previous.text, change.end) ||
    next.cursor !== change.start ||
    splitsTextPair(next.text, next.cursor)
  )
    return false;
  return next.text === previous.text.slice(0, change.start) + previous.text.slice(previous.cursor);
}

/** Rebase a proposed insertion onto a verified sequence of edits at the caret. */
export function inFlightCompletionAfterChanges(
  edit: ForegroundEdit,
  original: ForegroundSnapshot,
  current: ForegroundSnapshot,
): { kind: "remainder"; candidate: CompletedInsertion } | { kind: "consumed" } | undefined {
  if (
    edit.start !== original.cursor ||
    edit.end !== original.cursor ||
    typeof edit.text !== "string" ||
    current.text.slice(current.cursor) !== original.text.slice(original.cursor)
  )
    return undefined;

  const completedLeft = original.text.slice(0, original.cursor) + edit.text;
  if (
    !completedLeft.startsWith(current.text.slice(0, current.cursor)) ||
    splitsTextPair(completedLeft, current.cursor)
  )
    return undefined;

  const remaining = completedLeft.slice(current.cursor);
  if (!remaining) return { kind: "consumed" };
  return {
    kind: "remainder",
    candidate: {
      snapshot: current,
      edit: { ...edit, start: current.cursor, end: current.cursor, text: remaining },
    },
  };
}

export function reuseCompletion(
  candidate: CompletedInsertion,
  next: ForegroundSnapshot,
  changes: readonly ForegroundEdit[],
): ReturnType<typeof inFlightCompletionAfterChanges> {
  return insertedAtCursor(candidate.snapshot, next, changes) === undefined
    ? undefined
    : inFlightCompletionAfterChanges(candidate.edit, candidate.snapshot, next);
}
