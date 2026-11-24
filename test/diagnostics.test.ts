import { describe, expect, it } from "vite-plus/test";

import {
  createDiagnostics,
  DIAGNOSTIC_DOCUMENT_SCHEME,
  isDiagnosticDocument,
} from "../src/diagnostics/index";

describe("diagnostics", () => {
  it("correlates stages within a request and separates different requests", () => {
    let now = 100;
    const diagnostics = createDiagnostics({ clock: () => now });
    const first = diagnostics.begin();
    now = 105;
    first.record("eligibility", { reason: "eligible" });
    now = 112;
    first.record("routing");
    const second = diagnostics.begin();
    now = 115;
    second.record("request-start", { requestCount: 2 });
    now = 120;
    first.record("first-token", { inputTokens: 30, outputTokens: 4, cachedInputTokens: 10 });

    const events = diagnostics.snapshot();
    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({
      version: 1,
      stage: "eligibility",
      reason: "eligible",
      elapsedMs: 5,
    });
    expect(events[1]).toMatchObject({ stage: "routing", elapsedMs: 12 });
    expect(events[2]).toMatchObject({ stage: "request-start", elapsedMs: 3, requestCount: 2 });
    expect(events[3]).toMatchObject({
      stage: "first-token",
      elapsedMs: 20,
      inputTokens: 30,
      outputTokens: 4,
      cachedInputTokens: 10,
    });
    expect(events[0]!.requestId).toBeTruthy();
    expect(events[0]!.requestId).toBe(events[1]!.requestId);
    expect(events[0]!.requestId).toBe(events[3]!.requestId);
    expect(events[2]!.requestId).not.toBe(events[0]!.requestId);
  });

  it("retains each supported stage and reason without conflating outcomes", () => {
    const diagnostics = createDiagnostics();
    const scope = diagnostics.begin();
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
    for (const stage of stages) scope.record(stage);
    for (const reason of reasons) scope.record("validation", { reason });
    const events = diagnostics.snapshot();
    expect(events.slice(0, stages.length).map((event) => event.stage)).toEqual(stages);
    expect(events.slice(stages.length).map((event) => event.reason)).toEqual(reasons);
  });

  it("drops unknown stages and removes untrusted details before storing or writing", () => {
    const diagnostics = createDiagnostics();
    const scope = diagnostics.begin();
    scope.record("unknown" as never, { reason: "success" });
    scope.record("validation", {
      reason: "secret document contents",
      requestCount: -1,
      inputTokens: Number.NaN,
      outputTokens: Number.POSITIVE_INFINITY,
      cachedInputTokens: "42",
      document: "secret document contents",
    } as never);
    expect(diagnostics.snapshot()).toHaveLength(1);
    expect(diagnostics.snapshot()[0]).toEqual(expect.objectContaining({ stage: "validation" }));
    expect(diagnostics.snapshot()[0]).not.toHaveProperty("reason");
    expect(diagnostics.snapshot()[0]).not.toHaveProperty("requestCount");
    expect(diagnostics.snapshot()[0]).not.toHaveProperty("inputTokens");
    expect(diagnostics.snapshot()[0]).not.toHaveProperty("outputTokens");
    expect(diagnostics.snapshot()[0]).not.toHaveProperty("cachedInputTokens");
    expect(JSON.stringify(diagnostics.snapshot())).not.toContain("secret document contents");
    expect(diagnostics.render()).not.toContain("secret document contents");
  });

  it("accepts zero counts, rejects unsafe or fractional counts, and copies snapshots", () => {
    const diagnostics = createDiagnostics();
    const scope = diagnostics.begin();
    scope.record("response-usable", {
      requestCount: 0,
      inputTokens: 1.5,
      outputTokens: Number.MAX_SAFE_INTEGER + 1,
      cachedInputTokens: 0,
    });
    const event = diagnostics.snapshot()[0];
    expect(event).toMatchObject({ requestCount: 0, cachedInputTokens: 0 });
    expect(event).not.toHaveProperty("inputTokens");
    expect(event).not.toHaveProperty("outputTokens");
    expect(event).toBeDefined();
    event!.stage = "accepted";
    expect(diagnostics.snapshot()[0]?.stage).toBe("response-usable");
  });

  it("does not expose a reason getter that changes after validation", () => {
    const diagnostics = createDiagnostics();
    let accesses = 0;
    diagnostics.begin().record("validation", {
      get reason() {
        return ++accesses === 1 ? "success" : "secret document contents";
      },
    } as never);
    expect(JSON.stringify(diagnostics.snapshot())).not.toContain("secret document contents");
    expect(diagnostics.render()).not.toContain("secret document contents");
  });

  it("keeps elapsed time finite when finite clock values overflow on subtraction", () => {
    let now = -Number.MAX_VALUE;
    const diagnostics = createDiagnostics({ clock: () => now });
    const scope = diagnostics.begin();
    now = Number.MAX_VALUE;
    scope.record("routing");
    const event = diagnostics.snapshot()[0];
    expect(event).toBeDefined();
    expect(Number.isFinite(event!.elapsedMs)).toBe(true);
    expect(event!.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("renders only the current bounded snapshot as JSON lines", () => {
    const diagnostics = createDiagnostics({ capacity: 2 });
    expect(diagnostics.render()).toBe("");
    const scope = diagnostics.begin();
    scope.record("routing");
    scope.record("validation");
    scope.record("displayed");
    const rendered = diagnostics.render();
    expect(rendered.endsWith("\n")).toBe(false);
    expect(rendered.split("\n").map((line) => JSON.parse(line))).toEqual(diagnostics.snapshot());
    expect(diagnostics.snapshot().map((event) => event.stage)).toEqual(["validation", "displayed"]);
    scope.record("accepted");
    expect(
      diagnostics
        .render()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(diagnostics.snapshot());
    expect(diagnostics.snapshot().map((event) => event.stage)).toEqual(["displayed", "accepted"]);
  });

  it("uses the default for invalid capacities and caps large capacities", () => {
    for (const capacity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const diagnostics = createDiagnostics({ capacity });
      const scope = diagnostics.begin();
      for (let i = 0; i < 257; i++) scope.record("routing");
      expect(diagnostics.snapshot()).toHaveLength(256);
    }
    const diagnostics = createDiagnostics({ capacity: 2000 });
    const scope = diagnostics.begin();
    for (let i = 0; i < 1025; i++) scope.record("routing");
    expect(diagnostics.snapshot()).toHaveLength(1024);
  });

  it("recognizes diagnostic output documents", () => {
    expect(DIAGNOSTIC_DOCUMENT_SCHEME).toBe("next-edit-diagnostics");
    expect(isDiagnosticDocument(DIAGNOSTIC_DOCUMENT_SCHEME)).toBe(true);
    expect(isDiagnosticDocument("output")).toBe(true);
    expect(isDiagnosticDocument("file")).toBe(false);
  });
});
