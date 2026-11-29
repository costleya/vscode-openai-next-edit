import type * as VSCode from "vscode";
import type { ForegroundEdit, ForegroundSnapshot } from "../lifecycle";

function lineAt(text: string, cursor: number): string {
  const start = cursor ? text.lastIndexOf("\n", cursor - 1) + 1 : 0;
  const end = text.indexOf("\n", cursor);
  return text.slice(start, end < 0 ? undefined : text[end - 1] === "\r" ? end - 1 : end);
}

function normalized(text: string, original: string): string {
  const lf = text.replace(/\r\n/g, "\n");
  return original.includes("\r\n") ? lf.replace(/\n/g, "\r\n") : lf;
}

type Change = { start: number; end: number; text: string };
type Projection = { text: string; cursor: number };

function modelChange(original: string, edit: ForegroundEdit): Change | undefined {
  const proposed =
    original.slice(0, edit.start) + normalized(edit.text, original) + original.slice(edit.end);
  if (proposed === original) return undefined;
  let start = 0,
    oldEnd = original.length,
    newEnd = proposed.length;
  while (start < oldEnd && start < newEnd && original[start] === proposed[start]) start++;
  while (oldEnd > start && newEnd > start && original[oldEnd - 1] === proposed[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return { start, end: oldEnd, text: proposed.slice(start, newEnd) };
}

function project(snapshot: ForegroundSnapshot, changes: Change[]): Projection | undefined {
  if (!changes.length) return undefined;
  changes.sort((a, b) => a.start - b.start);
  let end = 0,
    previousStart = -1,
    cursor = snapshot.cursor,
    text = "";
  for (const change of changes) {
    if (
      change.start < end ||
      change.start === previousStart ||
      change.start > change.end ||
      change.end > snapshot.text.length ||
      (change.start <= snapshot.cursor && snapshot.cursor <= change.end)
    )
      return undefined;
    text += snapshot.text.slice(end, change.start) + change.text;
    previousStart = change.start;
    end = change.end;
    if (change.end < snapshot.cursor) cursor += change.text.length - (change.end - change.start);
  }
  text += snapshot.text.slice(end);
  return lineAt(snapshot.text, snapshot.cursor) === lineAt(text, cursor)
    ? { text, cursor }
    : undefined;
}

function nativeProjection(
  document: VSCode.TextDocument,
  snapshot: ForegroundSnapshot,
  action: VSCode.CodeAction,
): Projection | undefined {
  if (action.kind?.value !== "source.addMissingImports.ts" || action.disabled || !action.edit)
    return undefined;
  const entries = action.edit.entries();
  if (entries.length !== 1 || entries[0][0].toString() !== snapshot.uri) return undefined;
  const changes: Change[] = [];
  for (const item of entries[0][1]) {
    if (item.newEol !== undefined) return undefined;
    const start = document.offsetAt(item.range.start),
      end = document.offsetAt(item.range.end);
    const startPosition = document.positionAt(start),
      endPosition = document.positionAt(end);
    if (
      startPosition.line !== item.range.start.line ||
      startPosition.character !== item.range.start.character ||
      endPosition.line !== item.range.end.line ||
      endPosition.character !== item.range.end.character
    )
      return undefined;
    changes.push({ start, end, text: normalized(item.newText, snapshot.text) });
  }
  return project(snapshot, changes);
}

/** Return a cursor only when the native missing-import edit exactly matches the model edit. */
export async function missingImportCursor(
  v: typeof VSCode,
  document: VSCode.TextDocument,
  snapshot: ForegroundSnapshot,
  edit: ForegroundEdit,
  signal: AbortSignal,
): Promise<number | undefined> {
  if (!/^(typescript|typescriptreact|javascript|javascriptreact)$/.test(snapshot.languageId))
    return undefined;
  const change = modelChange(snapshot.text, edit);
  const proposed = change && project(snapshot, [change]);
  if (!proposed || signal.aborted) return undefined;
  let resolveUnavailable!: () => void;
  const timeout = new Promise<undefined>((resolve) => {
    resolveUnavailable = () => resolve(undefined);
  });
  signal.addEventListener("abort", resolveUnavailable, { once: true });
  const timer = setTimeout(resolveUnavailable, 500);
  try {
    const position = document.positionAt(snapshot.cursor);
    const actions = await Promise.race([
      v.commands.executeCommand<readonly VSCode.CodeAction[]>(
        "vscode.executeCodeActionProvider",
        document.uri,
        new v.Range(position, position),
        "source.addMissingImports.ts",
        10,
      ),
      timeout,
    ]);
    for (const action of actions ?? []) {
      const native = nativeProjection(document, snapshot, action);
      if (native?.text === proposed.text && native.cursor === proposed.cursor) return native.cursor;
    }
  } catch {
    // Native actions are optional; preserve normal behavior on provider failure.
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", resolveUnavailable);
  }
  return undefined;
}
