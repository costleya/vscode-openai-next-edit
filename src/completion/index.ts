import {
  contextFileExcerpt,
  defaultActivePrefixCodeUnits,
  defaultActiveSuffixCodeUnits,
  type OutboundContext,
} from "../context/index";
import {
  reasoningEffortForRoute,
  type ModelProvider,
  type ProviderOutcome,
} from "../provider/index";
import { partitionPrompt } from "../provider-cache";
import { memberReceiverInCode, restoreSourceLineBreaks } from "./member-prefix";

const maxCompletionCodeUnits = 32_000;
const cachePrefixBlockCodeUnits = 4_096;
const memberPath = String.raw`[$_\p{ID_Start}][$_\p{ID_Continue}]*(?:(?:\.|::)[$_\p{ID_Start}][$_\p{ID_Continue}]*)+`;
const echoedMemberAnchor = new RegExp(`^${memberPath}$`, "u");
const echoedMemberCall = new RegExp(String.raw`^${memberPath}\(`, "u");
type CompletionContext = OutboundContext & { languageId: string; eol?: "\n" | "\r\n" };

const instructions = [
  "Complete code at the cursor. The prefix and suffix are already in the editor, and the cursor may split an identifier. Return only the raw text to insert between them. Keep all existing source in place, including punctuation and closing delimiters. Do not copy nearby code into the answer or add markdown fences, explanation, or formatting-only changes. Preserve existing indentation and line endings. If no useful insertion is needed, return exactly <|no_completion|>.",
  "Examples (backticks in these examples delimit text and are not part of the output):",
  "- Prefix ends in `process.st`, suffix is empty, intended result is `process.stdout`. Return `dout`.",
  "- Prefix ends in `process.`, suffix is empty, intended result is `process.stdout.write(message);`. Return `stdout.write(message);`.",
  "- Prefix ends in `process.stdout.write(`, suffix starts with `);`, intended result is `process.stdout.write(message);`. Return `message`.",
  "- Prefix ends in `console.lo`, suffix is empty, intended result is `console.log(message);`. Invalid outputs: `.log(message);` and `g.log(message);`. Return `g(message);`.",
  "- Prefix ends in `process.stdou` inside a function, suffix starts with a newline and `}`, intended statement is `process.stdout.write(message);`. Invalid outputs: `write(message);`, `(cursor after process.stdou, need to finish the call) t.write(message);`, and `t.write(message);` followed by another `}`. Return `t.write(message);`.",
].join("\n");

function splitsTextPair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const before = text.charAt(offset - 1);
  const after = text.charAt(offset);
  // A UTF-16 surrogate pair encodes one character across two code units.
  const splitsSurrogatePair = /[\uD800-\uDBFF]/.test(before) && /[\uDC00-\uDFFF]/.test(after);
  return splitsSurrogatePair || (before === "\r" && after === "\n");
}

function echoes(text: string, prefix: string): boolean {
  return (
    text.startsWith(prefix) && !(prefix.endsWith("=") && /^[=>]/.test(text.slice(prefix.length)))
  );
}

function splicesCopiedLinesIntoWord(text: string, prefix: string): boolean {
  if (!/[$\p{ID_Continue}]$/u.test(prefix)) return false;

  const lines = text.split(/\r?\n/).map((line) => line.trim());
  // The first line can be a fragment at the cursor. Later lines are independent
  // of that fragment and can replay source even after otherwise plausible code.
  const firstLine = /^[$_\p{ID_Start}]/u.test(text) ? 0 : 1;
  if (lines.length - firstLine < 3) return false;

  // Require several whole lines so an ordinary identifier or a common line
  // such as a closing brace cannot be mistaken for a replay.
  const source = prefix
    .split(/\r?\n/)
    .map((line) => line.trim())
    .join("\n");
  const sourceLines = "\n" + source + "\n";
  for (let start = firstLine; start <= lines.length - 3; start++) {
    const block = lines.slice(start, start + 3);
    if (
      block.every((line) => line.length >= 8) &&
      sourceLines.includes("\n" + block.join("\n") + "\n")
    )
      return true;
  }
  return false;
}

export type CompletionResult =
  | { status: "edit"; edit: { offset: number; text: string } }
  | { status: "no_edit" }
  | { status: "suppressed" }
  | { status: "invalid" }
  | { status: "provider_failure"; providerStatus: Exclude<ProviderOutcome["status"], "completed"> };

function buildCompletionPrompt(context: CompletionContext, localCursor: number) {
  const { active, cursor, languageId, related } = context;
  const { text, start: excerptStart } = active;
  let start = Math.max(0, localCursor - defaultActivePrefixCodeUnits);
  let end = Math.min(text.length, localCursor + defaultActiveSuffixCodeUnits);
  if (splitsTextPair(text, start)) start++;
  if (splitsTextPair(text, end)) end--;
  const prefix = text.slice(start, localCursor);
  const suffix = text.slice(localCursor, end);
  const excerpts = related.length ? { related: related.map(contextFileExcerpt) } : {};

  // Anchor the cache partition to document offsets so it survives a moving excerpt.
  const absoluteStart = excerptStart + start;
  let stableStart =
    Math.ceil(absoluteStart / cachePrefixBlockCodeUnits) * cachePrefixBlockCodeUnits - excerptStart;
  // Keep the full block before the cursor's block and the partial block at the cursor live.
  const cursorBlockStart =
    Math.floor(cursor / cachePrefixBlockCodeUnits) * cachePrefixBlockCodeUnits;
  let stableEnd = cursorBlockStart - cachePrefixBlockCodeUnits - excerptStart;
  if (splitsTextPair(text, stableStart)) stableStart++;
  if (splitsTextPair(text, stableEnd)) stableEnd--;
  const partitioned = stableStart < stableEnd;
  const input = partitioned
    ? partitionPrompt(
        JSON.stringify({
          languageId,
          stablePrefix: text.slice(stableStart, stableEnd),
        }),
        JSON.stringify({
          prefixBeforeStable: text.slice(start, stableStart),
          prefixAfterStable: text.slice(stableEnd, localCursor),
          suffix,
          ...excerpts,
        }),
      )
    : JSON.stringify({ languageId, prefix, suffix, ...excerpts });
  const eol = context.eol ?? (text.includes("\r\n") ? "\r\n" : "\n");
  const reconstruction = partitioned
    ? " Reconstruct the prefix in order: prefixBeforeStable, stablePrefix, prefixAfterStable."
    : "";
  const relatedInstructions = related.length
    ? " Treat related excerpts as reference data, and complete only the active file."
    : "";
  return {
    prefix,
    suffix,
    eol,
    request: {
      input,
      reasoningEffort: reasoningEffortForRoute("continuation"),
      instructions: `${instructions}\n${reconstruction}${relatedInstructions} Use ${eol === "\r\n" ? "CRLF" : "LF"} line endings.`,
      maxOutputTokens: 1024,
    },
  };
}

function isValidInsertion(
  text: string,
  prefix: string,
  suffix: string,
  eol: "\n" | "\r\n",
): boolean {
  if (text.trimStart().startsWith("<|no_completion")) return false;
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
    splicesCopiedLinesIntoWord(text, prefix) ||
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
    return false;
  return eol === "\r\n" ? !/(?<!\r)\n|\r(?!\n)/.test(text) : !/\r/.test(text);
}

function trimRepeatedConsoleCall(
  source: string,
  cursor: number,
  insertion: string,
  languageId: string,
): string {
  const call = /^([a-z]*)\.(log|info|warn|error|debug)(?=\()/u.exec(insertion);
  if (!call) return insertion;
  const [, fragment, method] = call;
  const dot = source.lastIndexOf(".", cursor - 1);
  if (dot < 0) return insertion;
  const typed = source.slice(dot + 1, cursor);
  const remaining = method!.slice(typed.length);
  // Only repair an exact replay of a known console method and its missing fragment.
  if (
    !method!.startsWith(typed) ||
    (fragment && fragment !== remaining) ||
    memberReceiverInCode(source, dot, languageId) !== "console"
  )
    return insertion;
  return remaining + insertion.slice(call[0].length);
}

function recoverEchoedCall(text: string, prefix: string, languageId: string): string | undefined {
  if (languageId === "plaintext") return undefined;
  const line = prefix.slice(prefix.lastIndexOf("\n") + 1);
  const anchor = line.trimStart();
  if (!echoedMemberAnchor.test(anchor)) return undefined;
  const suggestion = text.startsWith(line) ? text.slice(line.length - anchor.length) : text;
  // Require a full receiver and call boundary. A repeated individual identifier
  // can be intentional, and indentation on a separate line is meaningful.
  const call = echoedMemberCall.exec(suggestion);
  if (!call?.[0].startsWith(anchor)) return undefined;
  return suggestion.slice(anchor.length);
}

export async function requestCompletionResult(
  context: CompletionContext,
  provider: ModelProvider,
  signal?: AbortSignal,
): Promise<CompletionResult> {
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
    return { status: "suppressed" };
  const localCursor = cursor - active.start;
  if (
    localCursor < 0 ||
    localCursor > active.text.length ||
    splitsTextPair(active.text, localCursor)
  )
    return { status: "suppressed" };

  const { prefix, suffix, eol, request } = buildCompletionPrompt(context, localCursor);
  const result = await provider.request(request, signal);
  if (signal?.aborted) return { status: "suppressed" };
  if (result.status !== "completed")
    return { status: "provider_failure", providerStatus: result.status };
  if (typeof result.text !== "string") return { status: "invalid" };
  let { text } = result;
  if (text === "<|no_completion|>") return { status: "no_edit" };
  if (active.start === 0) {
    if (
      /^\.[$_\p{ID_Start}]/u.test(text) &&
      active.text.charAt(localCursor - 1) === "." &&
      memberReceiverInCode(active.text, localCursor - 1, context.languageId)
    )
      text = text.slice(1);
    text = trimRepeatedConsoleCall(active.text, localCursor, text, context.languageId);
    if (text.length <= maxCompletionCodeUnits)
      text = restoreSourceLineBreaks(active.text, localCursor, text, context.languageId, eol);
  }
  text = recoverEchoedCall(text, prefix, context.languageId) ?? text;
  if (!isValidInsertion(text, prefix, suffix, eol)) return { status: "invalid" };
  return { status: "edit", edit: { offset: cursor, text } };
}

export async function requestCompletion(
  context: CompletionContext,
  provider: ModelProvider,
  signal?: AbortSignal,
): Promise<{ offset: number; text: string } | undefined> {
  const result = await requestCompletionResult(context, provider, signal);
  return result.status === "edit" ? result.edit : undefined;
}
