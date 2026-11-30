import { describe, expect, it } from "vite-plus/test";

import {
  createDiagnostics,
  DIAGNOSTIC_DOCUMENT_SCHEME,
  isDiagnosticDocument,
} from "../src/diagnostics/index";
import type { DiagnosticObservation, DiagnosticScope } from "../src/diagnostics/index";

describe("diagnostics", () => {
  it("retains only supported invalidation causes and never exposes untrusted values", () => {
    const diagnostics = createDiagnostics();
    const scope = diagnostics.begin();
    const causes = [
      "document-change",
      "selection-change",
      "diagnostics-change",
      "window-focus-change",
      "request-superseded",
    ] as const;
    for (const cause of causes) scope.record("invalidation", { cause } as never);
    scope.record("validation", { cause: "document-change" } as never);
    scope.record("invalidation", { cause: "secret document contents" } as never);
    const events = diagnostics.snapshot();
    expect(events.slice(0, causes.length).map((event) => (event as any).cause)).toEqual(causes);
    expect(events[causes.length]).not.toHaveProperty("cause");
    expect(events[causes.length + 1]).not.toHaveProperty("cause");
    expect(diagnostics.render()).not.toContain("secret document contents");
  });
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

  it("records delayed observations with exact elapsed time and sanitized metadata", () => {
    let now = 100;
    const diagnostics = createDiagnostics({ clock: () => now });
    const scope = diagnostics.begin();
    now = 150;
    scope.record("validation");
    now = 200;
    expect(
      scope.recordAt("first-token", 120, {
        reason: "success",
        inputTokens: 3,
        document: "secret document contents",
      } as never),
    ).toBe(true);
    expect(diagnostics.snapshot()).toEqual([
      {
        version: 1,
        requestId: 1,
        stage: "first-token",
        elapsedMs: 20,
        reason: "success",
        inputTokens: 3,
      },
      { version: 1, requestId: 1, stage: "validation", elapsedMs: 50 },
    ]);
    expect(diagnostics.render()).not.toContain("secret document contents");
    expect(diagnostics.render()).not.toContain("observedAt");
  });

  it("keeps delayed observations exact and clamps subsequent records when the clock regresses", () => {
    let now = 100;
    const diagnostics = createDiagnostics({ clock: () => now });
    const scope = diagnostics.begin();
    now = 150;
    scope.record("validation");
    now = 200;
    expect(scope.recordAt("first-token", 120)).toBe(true);
    now = 130;
    scope.record("displayed");
    expect(diagnostics.snapshot().map((event) => [event.stage, event.elapsedMs])).toEqual([
      ["first-token", 20],
      ["validation", 50],
      ["displayed", 50],
    ]);
  });

  it("retains the prior observation and elapsed time when the clock becomes nonfinite", () => {
    let now = 100;
    const diagnostics = createDiagnostics({ clock: () => now });
    const scope = diagnostics.begin();
    now = 150;
    scope.record("routing");
    now = Number.NaN;
    scope.record("validation");
    now = 140;
    scope.record("displayed");
    expect(diagnostics.snapshot().map((event) => [event.stage, event.elapsedMs])).toEqual([
      ["routing", 50],
      ["validation", 50],
      ["displayed", 50],
    ]);
  });

  it("orders across scopes by observation, preserves ties, and retains the newest events", () => {
    let now = 10;
    const diagnostics = createDiagnostics({ capacity: 3, clock: () => now });
    const first = diagnostics.begin();
    now = 20;
    const second = diagnostics.begin();
    now = 100;
    expect(first.recordAt("routing", 70)).toBe(true);
    expect(second.recordAt("validation", 40)).toBe(true);
    expect(second.recordAt("displayed", 70)).toBe(true);
    expect(first.recordAt("first-token", 50)).toBe(true);
    expect(first.recordAt("eligibility", 20)).toBe(true);
    expect(diagnostics.snapshot().map((event) => [event.stage, event.elapsedMs])).toEqual([
      ["first-token", 40],
      ["routing", 60],
      ["displayed", 50],
    ]);
    expect(
      diagnostics
        .render()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(diagnostics.snapshot());
  });

  it("accepts timestamps at scope start and current time", () => {
    let now = 10;
    const diagnostics = createDiagnostics({ clock: () => now });
    const scope = diagnostics.begin();
    now = 20;
    expect(scope.recordAt("eligibility", 10)).toBe(true);
    expect(scope.recordAt("accepted", 20)).toBe(true);
    expect(diagnostics.snapshot().map((event) => event.elapsedMs)).toEqual([0, 10]);
  });

  it("rejects invalid observations and stages without changing stored events", () => {
    let now = 10;
    const diagnostics = createDiagnostics({ clock: () => now });
    const scope = diagnostics.begin();
    now = 20;
    expect(scope.recordAt("routing", 15)).toBe(true);
    const before = diagnostics.render();
    for (const stamp of [NaN, Infinity, -Infinity, -1, 9, 21, "15"]) {
      expect(scope.recordAt("validation", stamp as number)).toBe(false);
    }
    expect(scope.recordAt("unknown" as never, 15)).toBe(false);
    expect(diagnostics.render()).toBe(before);
  });

  it("rejects observations when the start or current clock is invalid", () => {
    for (const invalid of [NaN, Infinity, -Infinity, -1]) {
      let now = invalid;
      const diagnostics = createDiagnostics({ clock: () => now });
      const invalidStart = diagnostics.begin();
      now = 10;
      expect(invalidStart.recordAt("routing", 5)).toBe(false);
      const validStart = diagnostics.begin();
      now = invalid;
      expect(validStart.recordAt("routing", 10)).toBe(false);
      expect(diagnostics.snapshot()).toEqual([]);
    }
  });

  it("delivers sanitized frozen observations with the emitting scope and timestamps", () => {
    let now = 100;
    const delivered: { observation: DiagnosticObservation; scope: DiagnosticScope }[] = [];
    const diagnostics = createDiagnostics({
      clock: () => now,
      observe: (observation, scope) => {
        delivered.push({ observation, scope });
      },
    });
    const scope = diagnostics.begin();
    const scopes = new WeakMap<DiagnosticScope, string>([[scope, "request"]]);
    now = 120;
    scope.record("routing", { reason: "success", document: "secret" } as never);
    now = 150;
    expect(scope.recordAt("first-token", 110, { inputTokens: 2, source: "secret" } as never)).toBe(
      true,
    );
    expect(delivered).toHaveLength(2);
    expect(delivered[0]?.scope).toBe(scope);
    expect(scopes.get(delivered[1]!.scope)).toBe("request");
    expect(delivered[0]?.observation).toEqual({
      version: 1,
      requestId: scope.requestId,
      stage: "routing",
      elapsedMs: 20,
      reason: "success",
      scopeStartedAtMs: 100,
      observedAtMs: 120,
    });
    expect(delivered[1]?.observation).toEqual({
      version: 1,
      requestId: scope.requestId,
      stage: "first-token",
      elapsedMs: 10,
      inputTokens: 2,
      scopeStartedAtMs: 100,
      observedAtMs: 110,
    });
    expect(Object.isFrozen(delivered[0]!.observation)).toBe(true);
    expect(Reflect.set(delivered[0]!.observation, "stage", "accepted")).toBe(false);
    expect(Reflect.set(scope, "requestId", 999)).toBe(false);
    expect(scope.requestId).toBe(delivered[0]!.observation.requestId);
    expect(JSON.stringify(delivered)).not.toContain("secret");
    expect(diagnostics.snapshot().map((event) => event.stage)).toEqual(["first-token", "routing"]);
    expect(diagnostics.render()).not.toContain("accepted");
  });

  it("observes accepted events even when they immediately fall outside capacity", () => {
    let now = 10;
    const stages: string[] = [];
    const diagnostics = createDiagnostics({
      capacity: 1,
      clock: () => now,
      observe: (event) => {
        stages.push(event.stage);
      },
    });
    const scope = diagnostics.begin();
    now = 30;
    scope.record("displayed");
    expect(scope.recordAt("routing", 20)).toBe(true);
    expect(stages).toEqual(["displayed", "routing"]);
    expect(diagnostics.snapshot().map((event) => event.stage)).toEqual(["displayed"]);
  });

  it("suppresses observation for invalid or backward clock samples while storing legacy records", () => {
    for (const invalid of [NaN, Infinity, -Infinity, -1, 9]) {
      let now = 10;
      const stages: string[] = [];
      const diagnostics = createDiagnostics({
        clock: () => now,
        observe: (event) => {
          stages.push(event.stage);
        },
      });
      const scope = diagnostics.begin();
      now = invalid;
      scope.record("routing");
      expect(stages).toEqual([]);
      expect(diagnostics.snapshot().map((event) => event.stage)).toEqual(["routing"]);
    }
    {
      let now = 10;
      const stages: string[] = [];
      const diagnostics = createDiagnostics({
        clock: () => now,
        observe: (event) => {
          stages.push(event.stage);
        },
      });
      const scope = diagnostics.begin();
      now = 20;
      scope.record("routing");
      now = 15;
      scope.record("validation");
      expect(stages).toEqual(["routing"]);
      expect(diagnostics.snapshot().map((event) => event.stage)).toEqual(["routing", "validation"]);
    }
    for (const invalid of [NaN, Infinity, -1]) {
      let now = invalid;
      const observations: DiagnosticObservation[] = [];
      const diagnostics = createDiagnostics({
        clock: () => now,
        observe: (event) => {
          observations.push(event);
        },
      });
      const scope = diagnostics.begin();
      now = 20;
      scope.record("routing");
      expect(observations).toEqual([]);
      expect(diagnostics.snapshot()).toHaveLength(1);
    }
  });

  it("isolates observer failures and suppresses recursive delivery while retaining nested records", async () => {
    let now = 10;
    let calls = 0;
    const diagnostics = createDiagnostics({
      clock: () => now,
      observe: (_event, scope) => {
        calls++;
        if (calls === 1) {
          scope.record("invalidation");
          throw new Error("observer failed");
        }
        return Promise.reject(new Error("observer rejected"));
      },
    });
    const scope = diagnostics.begin();
    now = 20;
    expect(() => scope.record("routing")).not.toThrow();
    expect(calls).toBe(1);
    expect(scope.recordAt("accepted", 20)).toBe(true);
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(diagnostics.snapshot().map((event) => event.stage)).toEqual([
      "routing",
      "invalidation",
      "accepted",
    ]);
  });

  it("recognizes diagnostic output documents", () => {
    expect(DIAGNOSTIC_DOCUMENT_SCHEME).toBe("next-edit-diagnostics");
    expect(isDiagnosticDocument(DIAGNOSTIC_DOCUMENT_SCHEME)).toBe(true);
    expect(isDiagnosticDocument("output")).toBe(true);
    expect(isDiagnosticDocument("file")).toBe(false);
  });

  it("retains only supported route values and the consumed reuse reason", () => {
    const diagnostics = createDiagnostics();
    const scope = diagnostics.begin();
    scope.record("routing", { route: "continuation" });
    scope.record("routing", { route: "next-edit" });
    scope.record("routing", { route: "private-source" } as never);
    scope.record("reuse", { reason: "consumed" });
    const events = diagnostics.snapshot();
    expect(events[0]).toMatchObject({ stage: "routing", route: "continuation" });
    expect(events[1]).toMatchObject({ stage: "routing", route: "next-edit" });
    expect(events[2]).not.toHaveProperty("route");
    expect(events[3]).toMatchObject({ stage: "reuse", reason: "consumed" });
    expect(diagnostics.render()).not.toContain("private-source");
  });

  it("captures a route accessor once before validation and never leaks later values", () => {
    const observed: DiagnosticObservation[] = [];
    const diagnostics = createDiagnostics({
      observe: (event) => {
        observed.push(event);
      },
    });
    const scope = diagnostics.begin();
    let reads = 0;
    const details = {
      get route() {
        reads++;
        return reads === 1 ? "continuation" : "private-route-secret";
      },
    };
    scope.record("routing", details as never);
    expect(reads).toBe(1);
    expect(diagnostics.snapshot()[0]).toMatchObject({ stage: "routing", route: "continuation" });
    expect(observed[0]).toMatchObject({ stage: "routing", route: "continuation" });
    expect(diagnostics.render()).not.toContain("private-route-secret");
    expect(JSON.stringify(observed)).not.toContain("private-route-secret");
  });

  it("does not admit a route that becomes valid only after its first read", () => {
    const observed: DiagnosticObservation[] = [];
    const diagnostics = createDiagnostics({
      observe: (event) => {
        observed.push(event);
      },
    });
    let reads = 0;
    const details = {
      get route() {
        reads++;
        return reads === 1 ? "private-route-secret" : "next-edit";
      },
    };
    diagnostics.begin().record("routing", details as never);
    expect(reads).toBe(1);
    expect(diagnostics.snapshot()[0]).not.toHaveProperty("route");
    expect(observed[0]).not.toHaveProperty("route");
    expect(diagnostics.render()).not.toContain("private-route-secret");
    expect(JSON.stringify(observed)).not.toContain("private-route-secret");
  });
});
