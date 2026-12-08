export type Diagnostic = {
  kind: string;
  code: string | number;
  identity?: string;
  start: number;
  end: number;
};
export type ParseResult =
  | { status: "available"; diagnostics: Diagnostic[] }
  | { status: "unavailable"; reason: string };
