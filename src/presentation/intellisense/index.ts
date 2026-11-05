import type { ForegroundEdit } from "../../lifecycle";
import type { CompletedInsertion } from "../../reuse";

/** The widget's selected completion in the candidate snapshot's UTF-16 offsets. */
export interface SelectedCompletion {
  readonly range: Readonly<{ start: number; end: number }>;
  readonly text: string;
}

function isTextBoundary(text: string, offset: number): boolean {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return false;
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return !(
    (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) ||
    (before === 0x0d && after === 0x0a)
  );
}

/**
 * Advertise the canonical result using the selected widget range when possible.
 * The adapter must recompute this for every widget selection (#21), and accept
 * only the exact advertised edit for the current snapshot (#13). The VS Code
 * integration still needs a fixture to verify the host's selection behavior.
 */
export function reconcileInlineSuggestion(
  candidate: CompletedInsertion,
  selected?: SelectedCompletion,
): ForegroundEdit | undefined {
  if (selected === undefined) return candidate.edit;

  const { text, cursor } = candidate.snapshot;
  const { start, end } = selected.range;
  if (
    !isTextBoundary(text, start) ||
    !isTextBoundary(text, end) ||
    end < start ||
    !Number.isInteger(cursor) ||
    cursor < start ||
    cursor > end ||
    /[\r\n]/.test(text.slice(start, end))
  ) {
    return undefined;
  }

  const { edit } = candidate;
  const result = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  const prefix = text.slice(0, start);
  const suffix = text.slice(end);
  if (
    result.length < prefix.length + suffix.length ||
    !result.startsWith(prefix) ||
    !result.endsWith(suffix)
  ) {
    return undefined;
  }

  const replacement = result.slice(prefix.length, result.length - suffix.length);
  if (!replacement.startsWith(selected.text) || replacement.length <= selected.text.length) {
    return undefined;
  }
  const reconciled = { ...edit, start, end, text: replacement };
  const canonicalEnd = edit.start + edit.text.length;
  if (edit.postApplyCursor === undefined && canonicalEnd !== start + replacement.length) {
    return { ...reconciled, postApplyCursor: canonicalEnd };
  }
  return reconciled;
}
