const stages = [
  "eligibility",
  "routing",
  "intellisense-shortlist",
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
  "consumed",
  "cache-miss",
  "suppressed",
  "success",
] as const;

const causes = [
  "document-change",
  "selection-change",
  "diagnostics-change",
  "window-focus-change",
  "active-editor-change",
  "request-superseded",
  "configuration-change",
  "credentials-change",
  "workspace-folders-change",
  "document-closed",
  "context-stale",
  "suggestion-dismissed",
  "controls-change",
  "session-disposed",
  "request-aborted",
  "native-acceptance",
  "preview-invalidated",
  "next-edit-error",
  "speculation-cancelled",
  "request-ineligible",
  "document-opened",
] as const;

export type DiagnosticStage = (typeof stages)[number];
export type DiagnosticReason = (typeof reasons)[number];
export type DiagnosticCause = (typeof causes)[number];
export type DiagnosticRoute = "continuation" | "next-edit";

export interface DiagnosticDetails {
  reason?: DiagnosticReason;
  cause?: DiagnosticCause;
  route?: DiagnosticRoute;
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

/** Ephemeral clock-domain timing; these timestamps do not measure editor paint. */
export interface DiagnosticObservation extends Readonly<DiagnosticEvent> {
  readonly scopeStartedAtMs: number;
  readonly observedAtMs: number;
}

export interface DiagnosticScope {
  readonly requestId: number;
  record(stage: DiagnosticStage, details?: DiagnosticDetails): void;
  recordAt(stage: DiagnosticStage, observedAtMs: number, details?: DiagnosticDetails): boolean;
}

export interface DiagnosticsOptions {
  capacity?: number;
  /** Must use the same time origin as timestamps passed to recordAt. */
  clock?: () => number;
  /**
   * Receives each accepted event with the supplied monotonic clock origin. Invalid or
   * regressing legacy clock observations are suppressed. Synchronous nested observer
   * deliveries are suppressed; asynchronous observers must not record diagnostics
   * after yielding, as that creates a new independent callback. Promise failures are isolated.
   */
  observe?: (observation: DiagnosticObservation, scope: DiagnosticScope) => void | Promise<void>;
}

const stageSet: ReadonlySet<string> = new Set(stages);
const reasonSet: ReadonlySet<string> = new Set(reasons);
const causeSet: ReadonlySet<string> = new Set(causes);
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
  const observe = options.observe;
  let notifying = false;
  const events: { event: DiagnosticEvent; observedAtMs: number }[] = [];
  let nextRequestId = 0;

  return {
    begin() {
      const requestId = ++nextRequestId;
      const start = clock();
      let elapsedMs = 0;
      let latestObservedAtMs = Number.isFinite(start) ? start : 0;
      function store(
        stage: DiagnosticStage,
        eventElapsedMs: number,
        observedAtMs: number,
        details?: DiagnosticDetails,
      ): DiagnosticEvent {
        const event: DiagnosticEvent = { version: 1, requestId, elapsedMs: eventElapsedMs, stage };
        if (details && typeof details === "object") {
          const reason = details.reason;
          if (typeof reason === "string" && reasonSet.has(reason)) {
            event.reason = reason;
          }
          const cause = details.cause;
          if (stage === "invalidation" && typeof cause === "string" && causeSet.has(cause)) {
            event.cause = cause as DiagnosticCause;
          }
          const route = details.route;
          if (route === "continuation" || route === "next-edit") event.route = route;
          for (const key of numericKeys) {
            const value = details[key];
            if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
              event[key] = value;
            }
          }
        }
        const index = events.findIndex((entry) => entry.observedAtMs > observedAtMs);
        if (index === -1) events.push({ event, observedAtMs });
        else events.splice(index, 0, { event, observedAtMs });
        if (events.length > capacity) events.shift();
        return event;
      }
      function notify(event: DiagnosticEvent, observedAtMs: number): void {
        if (!observe || notifying) return;
        notifying = true;
        try {
          const observation = Object.freeze({ ...event, scopeStartedAtMs: start, observedAtMs });
          void Promise.resolve(observe(observation, scope)).catch(() => {});
        } catch {
          // Observers must not interrupt requests.
        } finally {
          notifying = false;
        }
      }
      const scope: DiagnosticScope = Object.freeze<DiagnosticScope>({
        requestId,
        record(stage, details) {
          if (!stageSet.has(stage)) return;
          const now = clock();
          const elapsed = now - start;
          if (Number.isFinite(elapsed)) {
            elapsedMs = Math.max(elapsedMs, elapsed);
          }
          const canObserve =
            typeof start === "number" &&
            Number.isFinite(start) &&
            start >= 0 &&
            typeof now === "number" &&
            Number.isFinite(now) &&
            now >= 0 &&
            now >= latestObservedAtMs;
          if (Number.isFinite(now)) latestObservedAtMs = Math.max(latestObservedAtMs, now);
          const event = store(stage, elapsedMs, latestObservedAtMs, details);
          if (canObserve) notify(event, now);
        },
        recordAt(stage, observedAtMs, details) {
          if (
            !stageSet.has(stage) ||
            typeof observedAtMs !== "number" ||
            !Number.isFinite(observedAtMs) ||
            observedAtMs < 0
          )
            return false;
          const now = clock();
          if (
            typeof start !== "number" ||
            !Number.isFinite(start) ||
            start < 0 ||
            typeof now !== "number" ||
            !Number.isFinite(now) ||
            now < 0 ||
            observedAtMs < start ||
            observedAtMs > now
          )
            return false;
          const elapsed = observedAtMs - start;
          elapsedMs = Math.max(elapsedMs, elapsed);
          latestObservedAtMs = Math.max(latestObservedAtMs, observedAtMs);
          const event = store(stage, elapsed, observedAtMs, details);
          notify(event, observedAtMs);
          return true;
        },
      });
      return scope;
    },
    snapshot() {
      return events.map(({ event }) => ({ ...event }));
    },
    render() {
      return events.map(({ event }) => JSON.stringify(event)).join("\n");
    },
  };
}
