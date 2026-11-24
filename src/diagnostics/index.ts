const stages = [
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
] as const;

const reasons = [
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
] as const;

export type DiagnosticStage = (typeof stages)[number];
export type DiagnosticReason = (typeof reasons)[number];

export interface DiagnosticDetails {
  reason?: DiagnosticReason;
  requestCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export interface DiagnosticEvent extends DiagnosticDetails {
  version: 1;
  requestId: number;
  elapsedMs: number;
  stage: DiagnosticStage;
}

export interface DiagnosticScope {
  record(stage: DiagnosticStage, details?: DiagnosticDetails): void;
}

export interface DiagnosticsOptions {
  capacity?: number;
  clock?: () => number;
}

const stageSet: ReadonlySet<string> = new Set(stages);
const reasonSet: ReadonlySet<string> = new Set(reasons);
const numericKeys = ["requestCount", "inputTokens", "outputTokens", "cachedInputTokens"] as const;

export const DIAGNOSTIC_DOCUMENT_SCHEME = "next-edit-diagnostics";

export function isDiagnosticDocument(scheme: string): boolean {
  return scheme === "output" || scheme === DIAGNOSTIC_DOCUMENT_SCHEME;
}

export function createDiagnostics(options: DiagnosticsOptions = {}): {
  begin(): DiagnosticScope;
  snapshot(): readonly DiagnosticEvent[];
  render(): string;
} {
  const requestedCapacity = options.capacity;
  const capacity =
    typeof requestedCapacity === "number" &&
    Number.isSafeInteger(requestedCapacity) &&
    requestedCapacity > 0
      ? Math.min(requestedCapacity, 1024)
      : 256;
  const clock = options.clock ?? (() => performance.now());
  const events: DiagnosticEvent[] = [];
  let nextRequestId = 0;

  return {
    begin() {
      const requestId = ++nextRequestId;
      const start = clock();
      let elapsedMs = 0;
      return {
        record(stage, details) {
          if (!stageSet.has(stage)) return;
          const now = clock();
          const elapsed = now - start;
          if (Number.isFinite(elapsed)) {
            elapsedMs = Math.max(elapsedMs, elapsed);
          }
          const event: DiagnosticEvent = { version: 1, requestId, elapsedMs, stage };
          if (details && typeof details === "object") {
            const reason = details.reason;
            if (typeof reason === "string" && reasonSet.has(reason)) {
              event.reason = reason;
            }
            for (const key of numericKeys) {
              const value = details[key];
              if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
                event[key] = value;
              }
            }
          }
          if (events.length === capacity) events.shift();
          events.push(event);
        },
      };
    },
    snapshot() {
      return events.map((event) => ({ ...event }));
    },
    render() {
      return events.map((event) => JSON.stringify(event)).join("\n");
    },
  };
}
