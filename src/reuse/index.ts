import { memberReceiverInCode } from "../completion/member-prefix";
import type { ForegroundEdit, ForegroundSnapshot } from "../lifecycle";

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

function splitsPair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return (
    (before === 13 && after === 10) ||
    (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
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
    splitsPair(previous.text, previous.cursor) ||
    splitsPair(next.text, cursor)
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
    splitsPair(previous.text, change.start) ||
    splitsPair(previous.text, change.end) ||
    next.cursor !== change.start ||
    splitsPair(next.text, next.cursor)
  )
    return false;
  return next.text === previous.text.slice(0, change.start) + previous.text.slice(previous.cursor);
}

/** Rebase a proposed insertion onto a verified sequence of edits at the caret. */
export function inFlightCompletionAfterChanges(
  edit: ForegroundEdit,
  original: ForegroundSnapshot,
  current: ForegroundSnapshot,
): ReturnType<typeof completionAfterTyping> {
  if (edit.start !== original.cursor || edit.end !== original.cursor) return undefined;
  const right = original.text.slice(original.cursor);
  const originalLeft = original.text.slice(0, original.cursor);
  const left = current.text.slice(0, current.cursor);
  if (current.text.slice(current.cursor) !== right) return undefined;
  if (left.startsWith(originalLeft))
    return inFlightCompletionAfterTyping(edit, original, current, left.slice(originalLeft.length));
  if (!originalLeft.startsWith(left) || splitsPair(originalLeft, left.length)) return undefined;
  const missing = originalLeft.slice(left.length) + edit.text;
  return {
    kind: "remainder",
    candidate: {
      snapshot: current,
      edit: { ...edit, start: current.cursor, end: current.cursor, text: missing },
    },
  };
}

function completionAfterTyping(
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

export function inFlightCompletionAfterTyping(
  edit: ForegroundEdit,
  previous: ForegroundSnapshot,
  next: ForegroundSnapshot,
  typed: string,
): ReturnType<typeof completionAfterTyping> {
  const reused = completionAfterTyping(edit, previous, next, typed);
  const duplicateDot = edit.text.startsWith("..");
  if (
    (!duplicateDot && reused) ||
    edit.postApplyCursor !== undefined ||
    !/^\.(?:[$_\p{ID_Start}][$\p{ID_Continue}]*)?$/u.test(typed) ||
    !edit.text.startsWith(".")
  )
    return reused;

  const receiver = memberReceiverInCode(previous.text, previous.cursor, next.languageId);
  if (!receiver) return reused;

  const afterDot = duplicateDot ? edit.text.slice(1) : edit.text;
  const echo = `.${receiver}.`;
  const stripEcho =
    receiver.includes(".") &&
    afterDot.startsWith(echo) &&
    (typed === "." || !afterDot.startsWith(typed));
  const repaired = stripEcho ? afterDot.slice(echo.length - 1) : afterDot;
  if (repaired === edit.text || !/^\.(?:[$_\p{ID_Start}]|$)/u.test(repaired)) return reused;

  return completionAfterTyping({ ...edit, text: repaired }, previous, next, typed) ?? reused;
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
