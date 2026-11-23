import {
  defaultActivePrefixCodeUnits,
  defaultActiveSuffixCodeUnits,
  type OutboundContext,
} from "../context/index";
import type { ModelProvider } from "../provider/index";

const maxCompletionCodeUnits = 32_000;

const instructions =
  "Complete code at the cursor. Return only the raw text to insert, with no markdown fences, explanation, echoed context, or formatting-only changes. Preserve existing indentation and line endings.";

function unsafeBoundary(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  return (
    (/[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset])) ||
    (text[offset - 1] === "\r" && text[offset] === "\n")
  );
}

function echoes(text: string, prefix: string): boolean {
  return (
    text.startsWith(prefix) && !(prefix.endsWith("=") && /^[=>]/.test(text.slice(prefix.length)))
  );
}

export async function requestCompletion(
  context: OutboundContext & { languageId: string; eol?: "\n" | "\r\n" },
  provider: ModelProvider,
  signal?: AbortSignal,
): Promise<{ offset: number; text: string } | undefined> {
  const { active, cursor, selection } = context;
  if (
    signal?.aborted ||
    !Number.isSafeInteger(cursor) ||
    !Number.isSafeInteger(active.start) ||
    active.start < 0 ||
    selection.start !== cursor ||
    selection.end !== cursor ||
    typeof active.text !== "string" ||
    typeof context.languageId !== "string"
  )
    return undefined;
  const local = cursor - active.start;
  if (local < 0 || local > active.text.length || unsafeBoundary(active.text, local))
    return undefined;
  let start = Math.max(0, local - defaultActivePrefixCodeUnits);
  let end = Math.min(active.text.length, local + defaultActiveSuffixCodeUnits);
  if (unsafeBoundary(active.text, start)) start++;
  if (unsafeBoundary(active.text, end)) end--;
  const prefix = active.text.slice(start, local);
  const suffix = active.text.slice(local, end);
  const result = await provider.request(
    {
      input: JSON.stringify({ languageId: context.languageId, prefix, suffix }),
      instructions: `${instructions} Use ${context.eol === "\r\n" ? "CRLF" : context.eol === "\n" ? "LF" : active.text.includes("\r\n") ? "CRLF" : "LF"} line endings.`,
      maxOutputTokens: 1024,
    },
    signal,
  );
  if (signal?.aborted || result?.status !== "completed" || typeof result.text !== "string")
    return undefined;
  const text = result.text;
  const lastPrefixLine = prefix
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .pop()
    ?.trim();
  const trimmedText = text.trimStart();
  const echoesPrefixLine = !!lastPrefixLine && echoes(trimmedText, lastPrefixLine);
  const suffixLines = suffix
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstSuffixLine = suffixLines[0];
  const nextSuffixLine =
    firstSuffixLine && !/[\p{L}\p{N}_]/u.test(firstSuffixLine) ? suffixLines[1] : undefined;
  if (
    !text.trim() ||
    text.length > maxCompletionCodeUnits ||
    [...text].some((char) => {
      const code = char.charCodeAt(0);
      return (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127;
    }) ||
    /(^|\n)\s*```/.test(text) ||
    (prefix.length >= 8 && echoes(text, prefix)) ||
    (suffix.length > 0 && text.endsWith(suffix)) ||
    (!!lastPrefixLine && lastPrefixLine.length >= 8 && echoesPrefixLine) ||
    (!!lastPrefixLine &&
      /^[\p{L}_$][\p{L}\p{N}_$]*\s*=$/u.test(lastPrefixLine) &&
      echoesPrefixLine) ||
    (!!firstSuffixLine &&
      (firstSuffixLine.length >= 3 || firstSuffixLine === ");" || firstSuffixLine === ";") &&
      text.trimEnd().endsWith(firstSuffixLine)) ||
    (!!nextSuffixLine && nextSuffixLine.length >= 8 && text.trimEnd().endsWith(nextSuffixLine)) ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)
  )
    return undefined;
  const crlf = context.eol ? context.eol === "\r\n" : active.text.includes("\r\n");
  if ((crlf && /(?<!\r)\n|\r(?!\n)/.test(text)) || (!crlf && /\r/.test(text))) return undefined;
  return { offset: cursor, text };
}
