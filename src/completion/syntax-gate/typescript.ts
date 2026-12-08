import ts from "typescript";
import type { ParseResult } from "./types";

export function parseTypeScript(source: string, languageId: string): ParseResult | undefined {
  const kinds = {
    typescript: ts.ScriptKind.TS,
    typescriptreact: ts.ScriptKind.TSX,
    javascript: ts.ScriptKind.JS,
    javascriptreact: ts.ScriptKind.JSX,
  };
  if (!Object.hasOwn(kinds, languageId)) return undefined;
  const kind = kinds[languageId as keyof typeof kinds];
  const extension =
    kind === ts.ScriptKind.TSX
      ? "tsx"
      : kind === ts.ScriptKind.JSX
        ? "jsx"
        : kind === ts.ScriptKind.JS
          ? "js"
          : "ts";
  const parsed = ts.createSourceFile(
    `active.${extension}`,
    source,
    ts.ScriptTarget.Latest,
    true,
    kind,
  ) as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] };
  return {
    status: "available",
    diagnostics: parsed.parseDiagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      kind: "syntax",
      identity: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      start: diagnostic.start ?? 0,
      end: (diagnostic.start ?? 0) + (diagnostic.length ?? 0),
    })),
  };
}
