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
