import { describe, expect, it, vi } from "vite-plus/test";
import type { ForegroundEdit, ForegroundSnapshot } from "../src/lifecycle";
import { ANTICIPATION_CONFIGURATION, createAnticipationCoordinator } from "../src/anticipation";

const base: ForegroundSnapshot = {
  uri: "file:///a",
  editor: "editor",
  version: 1,
  text: "first\nsecond\nthird",
  languageId: "typescript",
  cursor: 1,
  selection: { start: 1, end: 1 },
  configurationRevision: 1,
  credentialRevision: 1,
  enabled: true,
  focused: true,
  snoozed: false,
  excluded: false,
  readOnly: false,
  supported: true,
  multilineSelection: false,
  snippetActive: false,
  tooLarge: false,
  recentBulkEdit: false,
};
const target: ForegroundSnapshot = { ...base, cursor: 6, selection: { start: 6, end: 6 } };
const edit: ForegroundEdit = { start: 6, end: 12, text: "replacement" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup() {
  let live: ForegroundSnapshot | undefined = base;
  let enabled = true;
  let busy = false;
  let allowed = true;
  let time = 0;
  const prepare = vi.fn(
    async (
      _target: ForegroundSnapshot,
      _signal: AbortSignal,
    ): Promise<{ key: string; request: string } | undefined> => ({
      key: "context",
      request: "request",
    }),
  );
  const request = vi.fn(
    async (
      _request: string,
      _target: ForegroundSnapshot,
      _signal: AbortSignal,
    ): Promise<ForegroundEdit | undefined> => edit,
  );
  const coordinator = createAnticipationCoordinator({
    snapshot: () => live,
    enabled: () => enabled,
    foregroundBusy: () => busy,
    eligible: () => allowed,
    prepare,
    request,
    now: () => time,
  });
  return {
    coordinator,
    prepare,
    request,
    setLive: (s: ForegroundSnapshot | undefined) => {
      live = s;
    },
    setEnabled: (v: boolean) => {
      enabled = v;
    },
    setBusy: (v: boolean) => {
      busy = v;
    },
    setAllowed: (v: boolean) => {
      allowed = v;
    },
    setTime: (v: number) => {
      time = v;
    },
  };
}

describe("anticipation", () => {
  it("is opt-in and discloses additional API requests", () => {
    expect(ANTICIPATION_CONFIGURATION["openaiNextEdit.anticipation"]).toMatchObject({
      default: false,
      type: "boolean",
    });
    expect(ANTICIPATION_CONFIGURATION["openaiNextEdit.anticipation"].description).toMatch(
      /additional API requests/i,
    );
  });
  it("predicts one next-line target and consumes an exact live match once", async () => {
    const h = setup();
    await h.coordinator.speculate();
    expect(h.prepare).toHaveBeenCalledTimes(1);
    expect(h.prepare.mock.calls[0]?.[0]).toEqual(target);
    expect(h.request).toHaveBeenCalledTimes(1);
    h.setLive(target);
    h.setBusy(true);
    expect(h.coordinator.take(target, "context")).toEqual(edit);
    expect(h.coordinator.take(target, "context")).toBeUndefined();
    h.coordinator.recordForegroundWait(12);
    h.coordinator.recordForegroundWait(-1);
    h.coordinator.recordForegroundWait(Infinity);
    expect(h.coordinator.metrics()).toEqual({
      hits: 1,
      misses: 1,
      extraRequests: 1,
      remainingWaitMs: 12,
    });
  });
  it("matches separately allocated selections with equal offsets", async () => {
    const h = setup();
    h.setLive({ ...base, selection: { ...base.selection } });
    await h.coordinator.speculate();
    h.setLive({ ...target, selection: { ...target.selection } });
    expect(
      h.coordinator.take({ ...target, selection: { ...target.selection } }, "context"),
    ).toEqual(edit);
  });
  it("isolates the captured snapshot from later mutation of the host selection", async () => {
    const h = setup();
    const selection = { start: 1, end: 1 };
    h.setLive({ ...base, selection });
    const pending = deferred<{ key: string; request: string } | undefined>();
    h.prepare.mockImplementation(() => pending.promise);
    const work = h.coordinator.speculate();
    selection.start = 3;
    selection.end = 3;
    h.setLive({ ...base, selection: { start: 1, end: 1 } });
    pending.resolve({ key: "context", request: "request" });
    await work;
    h.setLive({ ...target, selection: { ...target.selection } });
    expect(h.coordinator.take(target, "context")).toEqual(edit);
  });
  it.each([
    ["document", { uri: "file:///b" }],
    ["editor", { editor: "other" }],
    ["version", { version: 2 }],
    ["text", { text: "first\nchanged" }],
    ["language", { languageId: "other" }],
    ["configuration", { configurationRevision: 2 }],
    ["credentials", { credentialRevision: 2 }],
    ["position", { cursor: 7, selection: { start: 7, end: 7 } }],
  ])("rejects changed %s", async (_name, change) => {
    const h = setup();
    await h.coordinator.speculate();
    const actual = { ...target, ...change };
    h.setLive(actual);
    expect(h.coordinator.take(actual, "context")).toBeUndefined();
  });
  it("requires the same request context and an actual live target", async () => {
    const h = setup();
    await h.coordinator.speculate();
    h.setLive(target);
    expect(h.coordinator.take(target, "different")).toBeUndefined();
    await h.coordinator.speculate();
    expect(h.coordinator.take(target, "context")).toBeUndefined();
  });
  it.each([
    { enabled: false },
    { focused: false },
    { snoozed: true },
    { excluded: true },
    { readOnly: true },
    { supported: false },
    { multilineSelection: true },
    { snippetActive: true },
    { tooLarge: true },
    { recentBulkEdit: true },
    { version: NaN },
    { cursor: -1 },
    { cursor: 100 },
    { cursor: 1.5 },
    { selection: { start: 0, end: 1 } },
    { selection: { start: 1, end: 2 } },
  ])("does not speculate when ineligible: %o", async (change) => {
    const h = setup();
    h.setLive({ ...base, ...change });
    await h.coordinator.speculate();
    expect(h.prepare).not.toHaveBeenCalled();
  });
  it("respects missing editor, setting, foreground activity, policy and bounded target", async () => {
    const h = setup();
    h.setLive(undefined);
    await h.coordinator.speculate();
    h.setLive(base);
    h.setEnabled(false);
    await h.coordinator.speculate();
    h.setEnabled(true);
    h.setBusy(true);
    await h.coordinator.speculate();
    h.setBusy(false);
    h.setAllowed(false);
    await h.coordinator.speculate();
    h.setAllowed(true);
    h.setLive({ ...base, text: "one line" });
    await h.coordinator.speculate();
    h.setLive({ ...base, text: "one\n" });
    await h.coordinator.speculate();
    expect(h.prepare).not.toHaveBeenCalled();
  });
  it("retains only the base or predicted target and expires after five seconds", async () => {
    const h = setup();
    await h.coordinator.speculate();
    h.coordinator.update();
    h.setLive(target);
    h.coordinator.update();
    expect(h.coordinator.take(target, "context")).toEqual(edit);
    h.setLive(base);
    await h.coordinator.speculate();
    h.setLive({ ...target, cursor: 7, selection: { start: 7, end: 7 } });
    h.coordinator.update();
    h.setLive(target);
    expect(h.coordinator.take(target, "context")).toBeUndefined();
    h.setLive(base);
    await h.coordinator.speculate();
    h.setTime(5000);
    h.setLive(target);
    expect(h.coordinator.take(target, "context")).toBeUndefined();
  });
  it.each(["invalidate", "dispose", "foregroundStarted", "take"] as const)(
    "aborts pending preparation on %s",
    async (action) => {
      const h = setup();
      const pending = deferred<{ key: string; request: string } | undefined>();
      h.prepare.mockImplementation(() => pending.promise);
      const work = h.coordinator.speculate();
      const signal = h.prepare.mock.calls[0]?.[1];
      if (action === "take") h.coordinator.take(target, "context");
      else h.coordinator[action]();
      expect(signal?.aborted).toBe(true);
      pending.resolve({ key: "context", request: "request" });
      await work;
      expect(h.request).not.toHaveBeenCalled();
    },
  );
  it("discards late request results when live eligibility changes", async () => {
    const h = setup();
    const pending = deferred<ForegroundEdit | undefined>();
    h.request.mockImplementation(() => pending.promise);
    const work = h.coordinator.speculate();
    await Promise.resolve();
    const signal = h.request.mock.calls[0]?.[2];
    h.setAllowed(false);
    h.coordinator.update();
    expect(signal?.aborted).toBe(true);
    pending.resolve(edit);
    await work;
    h.setAllowed(true);
    h.setLive(target);
    expect(h.coordinator.take(target, "context")).toBeUndefined();
  });
  it("preserves a completed candidate when foreground starts", async () => {
    const h = setup();
    await h.coordinator.speculate();
    h.coordinator.foregroundStarted();
    h.setLive(target);
    h.setBusy(true);
    expect(h.coordinator.take(target, "context")).toEqual(edit);
  });
  it.each(["setting", "policy", "foreground"] as const)(
    "drops a pending result when %s changes without an update event",
    async (reason) => {
      const h = setup();
      const pending = deferred<ForegroundEdit | undefined>();
      h.request.mockImplementation(() => pending.promise);
      const work = h.coordinator.speculate();
      await Promise.resolve();
      if (reason === "setting") h.setEnabled(false);
      if (reason === "policy") h.setAllowed(false);
      if (reason === "foreground") h.setBusy(true);
      pending.resolve(edit);
      await work;
      h.setEnabled(true);
      h.setAllowed(true);
      h.setBusy(false);
      h.setLive(target);
      expect(h.coordinator.take(target, "context")).toBeUndefined();
    },
  );
  it("supersedes an older speculation and ignores its late result", async () => {
    const h = setup();
    const pending = deferred<ForegroundEdit | undefined>();
    h.request.mockImplementationOnce(() => pending.promise);
    const older = h.coordinator.speculate();
    await Promise.resolve();
    const oldSignal = h.request.mock.calls[0]?.[2];
    await h.coordinator.speculate();
    expect(oldSignal?.aborted).toBe(true);
    pending.resolve({ start: 0, end: 0, text: "stale" });
    await older;
    h.setLive(target);
    expect(h.coordinator.take(target, "context")).toEqual(edit);
  });
  it("aborts pending preparation at the five-second deadline", async () => {
    vi.useFakeTimers();
    try {
      const h = setup();
      const pending = deferred<{ key: string; request: string } | undefined>();
      h.prepare.mockImplementation(() => pending.promise);
      const work = h.coordinator.speculate();
      const signal = h.prepare.mock.calls[0]?.[1];
      await vi.advanceTimersByTimeAsync(4999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      pending.resolve({ key: "context", request: "request" });
      await work;
      expect(h.request).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("uses the default clock when the host does not provide one", async () => {
    let live = base;
    const coordinator = createAnticipationCoordinator({
      snapshot: () => live,
      enabled: () => true,
      foregroundBusy: () => false,
      eligible: () => true,
      prepare: async () => ({ key: "context", request: "request" }),
      request: async () => edit,
    });
    await coordinator.speculate();
    live = target;
    expect(coordinator.take(target, "context")).toEqual(edit);
  });
  it("does not prepare a target forbidden by automatic-request policy", async () => {
    const prepare = vi.fn(async () => ({ key: "context", request: "request" }));
    const coordinator = createAnticipationCoordinator({
      snapshot: () => base,
      enabled: () => true,
      foregroundBusy: () => false,
      eligible: (snapshot) => snapshot.cursor === base.cursor,
      prepare,
      request: async () => edit,
    });
    await coordinator.speculate();
    expect(prepare).not.toHaveBeenCalled();
  });
  it("rechecks the live snapshot before starting preparation", async () => {
    const prepare = vi.fn(async () => ({ key: "context", request: "request" }));
    let reads = 0;
    const coordinator = createAnticipationCoordinator({
      snapshot: () => (++reads === 1 ? base : { ...base, version: 2 }),
      enabled: () => true,
      foregroundBusy: () => false,
      eligible: () => true,
      prepare,
      request: async () => edit,
    });
    await coordinator.speculate();
    expect(prepare).not.toHaveBeenCalled();
  });
  it("does not prepare or reuse a prediction when the editor disappears during revalidation", async () => {
    const prepare = vi.fn(async () => ({ key: "context", request: "request" }));
    const request = vi.fn(async () => edit);
    let reads = 0;
    const coordinator = createAnticipationCoordinator({
      snapshot: () => (++reads <= 2 ? base : undefined),
      enabled: () => true,
      foregroundBusy: () => false,
      eligible: () => true,
      prepare,
      request,
    });
    await coordinator.speculate();
    expect(prepare).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(coordinator.take(target, "context")).toBeUndefined();
  });
  it("handles failed and invalid speculative results without surfacing them", async () => {
    const h = setup();
    h.prepare.mockRejectedValueOnce(new Error("failed"));
    await h.coordinator.speculate();
    h.prepare.mockResolvedValueOnce(undefined);
    await h.coordinator.speculate();
    h.request.mockRejectedValueOnce(new Error("failed"));
    await h.coordinator.speculate();
    for (const invalid of [
      undefined,
      { start: -1, end: 0, text: "x" },
      { start: 2, end: 1, text: "x" },
      { start: 0, end: 100, text: "x" },
      { start: NaN, end: 1, text: "x" },
    ]) {
      h.request.mockResolvedValueOnce(invalid);
      await h.coordinator.speculate();
    }
    h.setLive(target);
    expect(h.coordinator.take(target, "context")).toBeUndefined();
    h.coordinator.dispose();
    await h.coordinator.speculate();
  });
});
