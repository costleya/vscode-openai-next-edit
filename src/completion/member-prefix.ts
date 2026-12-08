const memberPath =
  /^[$_\p{ID_Start}][$\p{ID_Continue}]*(?:\.[$_\p{ID_Start}][$\p{ID_Continue}]*)*$/u;
const quotedString = /"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'/.source;
const templateText = /[^`\\$]|\\[\s\S]|\$(?!\{)/.source;
const expressionToken = /[^{}"'`/\\]/.source + "|" + quotedString;
// Allow a brace pair in an interpolation, as in a simple object literal.
const interpolation = String.raw`\$\{(?:${expressionToken}|\{(?:${expressionToken})*\})*\}`;
const template = "`(?:" + templateText + "|" + interpolation + ")*`";
const jsxOpening =
  /<\s*(?:>|[$_\p{ID_Start}][-.$:\p{ID_Continue}]*(?:\s+[$_\p{ID_Start}][-:$\p{ID_Continue}]*)*(?:\s*[/>=]|\s+\{))/u;
const sourceTokens = [
  /([^"'`/\\]+)/.source,
  /\/\/[^\r\n\u2028\u2029]*|\/\*[^]*?\*\//.source,
  quotedString,
  template,
].join("|");
const escapedLineBreak = /\\(?:r\\n|n)/;

/** Decline classification when the source contains an incomplete or ambiguous token. */
export function assignmentContinuationInCode(
  text: string,
  cursor: number,
  languageId: string,
): boolean {
  if (!/^(?:java|type)script$/.test(languageId)) return false;
  const prefix = text.slice(0, cursor);
  if (!/=[\t ]*(?:\r?\n[\t ]*)?$/.test(prefix) || /<!--|-->/.test(prefix)) return false;
  const token = new RegExp(sourceTokens, "y");
  token.lastIndex = prefix.match(/^#![^\r\n\u2028\u2029]*/)?.[0].length ?? 0;
  const assignment = prefix.lastIndexOf("=");
  let assignmentInCode = false;
  const code: string[] = [];
  while (token.lastIndex < prefix.length) {
    const start = token.lastIndex;
    const match = token.exec(prefix);
    if (!match || (match[1] && /#/.test(match[1]))) return false;
    code.push(match[1] ?? " ");
    if (match[1] && start <= assignment && token.lastIndex > assignment) assignmentInCode = true;
  }
  return assignmentInCode && !jsxOpening.test(code.join(""));
}

/** Restore serialized line breaks in JS/TS code, leaving literal and comment text alone. */
export function restoreSourceLineBreaks(
  text: string,
  cursor: number,
  insertion: string,
  languageId: string,
  eol: "\n" | "\r\n",
): string {
  if (!escapedLineBreak.test(insertion) || !/^(?:java|type)script$/.test(languageId))
    return insertion;

  const source = text.slice(0, cursor) + insertion;
  if (/<!--|-->/.test(source)) return insertion;
  const token = new RegExp(sourceTokens, "y");
  token.lastIndex = source.match(/^#![^\r\n\u2028\u2029]*/)?.[0].length ?? 0;
  const code: string[] = [];
  const repaired: string[] = [];
  let segmentStart = cursor;
  while (token.lastIndex < source.length) {
    const offset = token.lastIndex;
    const match = token.exec(source);
    if (match) {
      code.push(match[1] ?? " ");
      continue;
    }
    const escape = source.slice(offset, offset + 4).match(escapedLineBreak);
    if (offset < cursor || escape?.index !== 0) break;
    repaired.push(source.slice(segmentStart, offset), eol);
    segmentStart = offset + escape[0].length;
    token.lastIndex = segmentStart;
    code.push(eol);
  }
  if (!repaired.length || jsxOpening.test(code.join(""))) return insertion;
  return repaired.join("") + source.slice(segmentStart);
}

/** Recognize a standalone JS/TS member receiver when the preceding source is unambiguous. */
export function memberReceiverInCode(
  text: string,
  cursor: number,
  languageId: string,
): string | undefined {
  if (!/^(?:java|type)script$/.test(languageId)) return undefined;
  const lineStart = text.lastIndexOf("\n", cursor - 1) + 1;
  const receiver = text.slice(lineStart, cursor).trimStart();
  // Numeric literals can legitimately take a second dot, as in 42..toString().
  if (!memberPath.test(receiver)) return undefined;

  // Skip complete source tokens. Decline repair at delimiters we cannot pair
  // conservatively, such as an open template or a complex template expression.
  const prefix = text.slice(0, lineStart).replace(/^#![^\r\n\u2028\u2029]*/, "");
  if (/<!--|-->/.test(prefix)) return undefined;
  const token = new RegExp(sourceTokens, "y");
  const code: string[] | undefined = languageId === "javascript" ? [] : undefined;
  while (token.lastIndex < prefix.length) {
    const match = token.exec(prefix);
    if (!match) return undefined;
    code?.push(match[1] ?? " ");
  }
  // JSX can occur in .js files. Ignore tag text in strings while still
  // recognizing an opening tag whose name and > are separated by a comment.
  if (code && jsxOpening.test(code.join(""))) return undefined;
  return receiver;
}
