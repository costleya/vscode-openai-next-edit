import { parseTypeScript } from "./syntax-gate/typescript";
import type { Diagnostic, ParseResult } from "./syntax-gate/types";

const maxParserSourceCodeUnits = 64_000;
const maxParserDiagnostics = 512;

export type SyntaxGateResult =
  | { status: "pass"; introduced: [] }
  | { status: "introduced"; introduced: Diagnostic[] }
  | { status: "unavailable"; reason: string };

async function diagnose(source: string, languageId: string): Promise<ParseResult> {
  if (source.length > maxParserSourceCodeUnits)
    return { status: "unavailable", reason: "source exceeds parser limit" };
  try {
    const typescript = parseTypeScript(source, languageId);
    if (typescript) return typescript;
    return { status: "unavailable", reason: "unsupported language" };
  } catch (error) {
    return {
      status: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function validDiagnostics(
  result: ParseResult,
  length: number,
): result is { status: "available"; diagnostics: Diagnostic[] } {
  return (
    result.status === "available" &&
    Array.isArray(result.diagnostics) &&
    result.diagnostics.length <= maxParserDiagnostics &&
    result.diagnostics.every(
      (item) =>
        item &&
        typeof item.kind === "string" &&
        (typeof item.code === "string" || typeof item.code === "number") &&
        (item.identity === undefined || typeof item.identity === "string") &&
        Number.isSafeInteger(item.start) &&
        Number.isSafeInteger(item.end) &&
        item.start >= 0 &&
        item.start <= item.end &&
        item.end <= length,
    )
  );
}

function mappedSpans(
  diagnostic: Diagnostic,
  start: number,
  end: number,
  insertedLength: number,
): [number, number][] {
  const delta = insertedLength - (end - start);
  if (start === end && diagnostic.start === start && diagnostic.end === start)
    return [
      [start, start],
      [start + insertedLength, start + insertedLength],
    ];
  if (diagnostic.end <= start) return [[diagnostic.start, diagnostic.end]];
  if (diagnostic.start >= end) return [[diagnostic.start + delta, diagnostic.end + delta]];
  return [
    [Math.min(diagnostic.start, start), Math.max(start + insertedLength, diagnostic.end + delta)],
  ];
}

/** Compare parser diagnostics before and after an inline replacement. */
export async function compareReplacementDiagnostics({
  source,
  start,
  end,
  insertion,
  languageId,
  signal,
}: {
  source: string;
  start: number;
  end: number;
  insertion: string;
  languageId: string;
  signal?: AbortSignal;
}): Promise<SyntaxGateResult> {
  if (
    typeof source !== "string" ||
    typeof insertion !== "string" ||
    typeof languageId !== "string" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > source.length
  )
    return { status: "unavailable", reason: "invalid input" };
  const edited = source.slice(0, start) + insertion + source.slice(end);
  if (signal?.aborted) return { status: "unavailable", reason: "Parser request canceled" };
  const before = await diagnose(source, languageId);
  const after = await diagnose(edited, languageId);
  if (before.status === "unavailable") return before;
  if (after.status === "unavailable") return after;
  if (!validDiagnostics(before, source.length))
    return { status: "unavailable", reason: "invalid diagnostics" };
  if (!validDiagnostics(after, edited.length))
    return { status: "unavailable", reason: "invalid diagnostics" };
  const beforeDiagnostics = before.diagnostics;
  const afterDiagnostics = after.diagnostics;

  const previousByMatchKey = new Map<string, number[]>();
  for (let index = 0; index < beforeDiagnostics.length; index++) {
    const previous = beforeDiagnostics[index];
    for (const [mappedStart, mappedEnd] of mappedSpans(previous, start, end, insertion.length)) {
      const key = JSON.stringify([
        previous.code,
        previous.kind,
        previous.identity,
        mappedStart,
        mappedEnd,
      ]);
      const candidates = previousByMatchKey.get(key);
      if (candidates) candidates.push(index);
      else previousByMatchKey.set(key, [index]);
    }
  }
  const matched = new Map<number, number>();
  function match(index: number, seen: Set<number>): boolean {
    const current = afterDiagnostics[index];
    const candidates =
      previousByMatchKey.get(
        JSON.stringify([current.code, current.kind, current.identity, current.start, current.end]),
      ) ?? [];
    for (const previousIndex of candidates) {
      if (seen.has(previousIndex)) continue;
      seen.add(previousIndex);
      const conflictingMatch = matched.get(previousIndex);
      if (conflictingMatch === undefined || match(conflictingMatch, seen)) {
        matched.set(previousIndex, index);
        return true;
      }
    }
    return false;
  }
  for (let index = 0; index < afterDiagnostics.length; index++) match(index, new Set());
  const accounted = new Set(matched.values());
  const introduced = afterDiagnostics.filter((_, index) => !accounted.has(index));
  return introduced.length
    ? { status: "introduced", introduced }
    : { status: "pass", introduced: [] };
}
