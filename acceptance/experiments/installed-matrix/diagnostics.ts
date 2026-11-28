const stages = new Set([
  "eligibility",
  "routing",
  "request-start",
  "first-token",
  "response-usable",
  "validation",
  "invalidation",
  "reuse",
  "anticipation",
  "provider-handoff",
  "displayed",
  "accepted",
]);
const reasons = new Set([
  "eligible",
  "ineligible",
  "diagnostic-document",
  "disabled",
  "no-edit",
  "unchanged",
  "invalid-response",
  "refusal",
  "timeout",
  "cancelled",
  "transport-error",
  "authentication-error",
  "rate-limit",
  "stale",
  "reused",
  "cache-miss",
  "suppressed",
  "success",
]);
import type { TextDocument } from "vscode";

type SafeEvent = Record<string, string | number>;
type ObservedEvent = Record<string, unknown>;

export const summarize = (documents: readonly TextDocument[]) => {
  const doc = documents.find((d) => !d.isClosed && d.uri.scheme === "next-edit-diagnostics");
  if (!doc) return { open: false };
  const text = doc.getText();
  const result = {
    open: true,
    freshness: "unknown-refresh-explicitly",
    sourceMarkerAbsent:
      !text.includes("SYNTHETIC_EXCLUDED_MARKER_30_91E6") &&
      !text.includes("Math.max(0") &&
      !text.includes("SYNTHETIC_RESULT"),
    forbiddenMarkerAbsent: !text.includes("MATRIX_FORBIDDEN_SENTINEL"),
    dummyKeyAbsent: !text.includes("fixture-only-no-network"),
    events: [] as SafeEvent[],
    malformedLines: 0,
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      result.malformedLines++;
      continue;
    }
    if (!item || typeof item !== "object" || !stages.has(item.stage)) {
      result.malformedLines++;
      continue;
    }
    const safe: SafeEvent = { stage: item.stage };
    if (reasons.has(item.reason)) safe.reason = item.reason;
    for (const key of [
      "requestId",
      "elapsedMs",
      "requestCount",
      "inputTokens",
      "outputTokens",
      "cachedInputTokens",
    ])
      if (typeof item[key] === "number" && Number.isFinite(item[key]) && item[key] >= 0)
        safe[key] = item[key];
    result.events.push(safe);
  }
  return result;
};

export const observation = (item: ObservedEvent) => {
  if (
    !item ||
    typeof item.stage !== "string" ||
    !stages.has(item.stage) ||
    typeof item.scopeKind !== "string" ||
    !["manual", "automatic", "speculative", "publication"].includes(item.scopeKind)
  )
    return undefined;
  const safe: SafeEvent = { stage: item.stage, scopeKind: item.scopeKind };
  if (typeof item.reason === "string" && reasons.has(item.reason)) safe.reason = item.reason;
  for (const key of [
    "requestId",
    "relatedRequestId",
    "scopeStartedAtMs",
    "observedAtMs",
    "elapsedMs",
    "requestCount",
    "inputTokens",
    "outputTokens",
    "cachedInputTokens",
  ])
    if (typeof item[key] === "number" && Number.isFinite(item[key]) && item[key] >= 0)
      safe[key] = item[key];
  return safe;
};
