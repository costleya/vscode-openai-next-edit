import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createForegroundCoordinator,
  type ForegroundHost,
  type ForegroundSnapshot,
} from "../src/lifecycle/index";

const initial = (): ForegroundSnapshot => ({
  editor: 1,
  uri: "file:///a.ts",
  version: 1,
  text: "hello world",
  languageId: "typescript",
  cursor: 5,
  selection: { start: 5, end: 5 },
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
});
const edit = { start: 6, end: 11, text: "there" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function setup() {
  let snapshot: ForegroundSnapshot | undefined = initial();
  const host: ForegroundHost<string, string, string> = {
    snapshot: () => snapshot,
    context: vi.fn(async () => "context"),
    history: vi.fn(async () => "history"),
    intent: vi.fn(async () => "intent"),
    request: vi.fn(async () => edit),
    present: vi.fn(),
    clear: vi.fn(),
    apply: vi.fn(() => true),
    reveal: vi.fn((offset) => {
      snapshot = { ...snapshot!, cursor: offset, selection: { start: offset, end: offset } };
    }),
  };
  return {
    host,
    coordinator: createForegroundCoordinator(host),
    get: () => snapshot!,
    set: (s: ForegroundSnapshot | undefined) => {
      snapshot = s;
    },
  };
}
afterEach(() => vi.useRealTimers());

describe("foreground coordinator", () => {
  it.each(["automatic", "manual"] as const)(
    "suppresses %s work when ineligible and recovers",
    async (kind) => {
      const cases: Partial<ForegroundSnapshot>[] = [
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
        { cursor: 12 },
        { selection: { start: -1, end: 5 } },
        { selection: { start: 6, end: 5 } },
        { selection: { start: 5, end: 12 } },
      ];
      for (const change of cases) {
        const h = setup();
        h.set({ ...initial(), ...change });
        await h.coordinator.trigger(kind);
        expect(h.host.context).not.toHaveBeenCalled();
        h.set(initial());
        await h.coordinator.trigger(kind);
        expect(h.host.present).toHaveBeenCalledWith(
          edit,
          expect.objectContaining({ uri: "file:///a.ts" }),
        );
      }
      const h = setup();
      h.set(undefined);
      await h.coordinator.trigger(kind);
      expect(h.host.context).not.toHaveBeenCalled();
    },
  );

  it.each(["context", "history", "intent", "request"] as const)(
    "rejects stale identity after %s resolves",
    async (stage) => {
      const changes: Partial<ForegroundSnapshot>[] = [
        { editor: 2 },
        { uri: "file:///b.ts" },
        { version: 2 },
        { text: "hello worle" },
        { languageId: "javascript" },
        { cursor: 4 },
        { selection: { start: 4, end: 5 } },
        { selection: { start: 5, end: 6 } },
        { configurationRevision: 2 },
        { credentialRevision: 2 },
        { focused: false },
      ];
      for (const change of changes) {
        const h = setup();
        const pending = deferred<any>();
        const entered = deferred<void>();
        vi.mocked(h.host[stage]).mockImplementationOnce(() => {
          entered.resolve();
          return pending.promise;
        });
        const work = h.coordinator.trigger("automatic");
        await entered.promise;
        h.set({ ...h.get(), ...change });
        pending.resolve(stage === "request" ? edit : stage);
        await work;
        expect(h.host.present).not.toHaveBeenCalled();
      }
    },
  );

  it("coalesces identical work, aborts superseded work, and discards late results", async () => {
    const h = setup();
    const first = deferred<typeof edit>();
    const entered = deferred<void>();
    vi.mocked(h.host.request).mockImplementationOnce(() => {
      entered.resolve();
      return first.promise;
    });
    const old = h.coordinator.trigger("automatic");
    expect(h.coordinator.trigger("manual")).toBe(old);
    await entered.promise;
    const signal = vi.mocked(h.host.request).mock.calls[0][2];
    h.set({ ...h.get(), version: 2, text: "hello there" });
    await h.coordinator.trigger("automatic");
    expect(signal.aborted).toBe(true);
    first.resolve(edit);
    await old;
    expect(h.host.present).toHaveBeenCalledTimes(1);
    expect(vi.mocked(h.host.present).mock.calls[0][1].version).toBe(2);
  });
  it("aborts queued work before it starts", async () => {
    const h = setup();
    const work = h.coordinator.trigger("automatic");
    h.coordinator.invalidate();
    await work;
    expect(h.host.context).not.toHaveBeenCalled();
  });
  it("accepts only a current complete result and clears it once", async () => {
    const h = setup();
    await h.coordinator.trigger("manual");
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(edit, expect.objectContaining({ version: 1 }));
    expect(await h.coordinator.accept()).toBe(false);
    await h.coordinator.trigger("manual");
    h.set({ ...h.get(), version: 2 });
    expect(await h.coordinator.accept()).toBe(false);
    expect(h.host.apply).toHaveBeenCalledTimes(1);
  });
  it("rejects malformed and absent edits and handles failed stages", async () => {
    for (const result of [
      undefined,
      { ...edit, start: -1 },
      { ...edit, start: 8, end: 7 },
      { ...edit, end: 12 },
      { ...edit, start: 0.5 },
      { ...edit, text: 3 },
    ]) {
      const h = setup();
      vi.mocked(h.host.request).mockResolvedValueOnce(result as typeof edit);
      await h.coordinator.trigger("manual");
      expect(h.host.present).not.toHaveBeenCalled();
    }
    for (const stage of ["context", "history", "intent", "request"] as const) {
      const h = setup();
      vi.mocked(h.host[stage]).mockRejectedValueOnce(new Error("failed"));
      await expect(h.coordinator.trigger("manual")).resolves.toBeUndefined();
      expect(h.host.present).not.toHaveBeenCalled();
    }
    for (const stage of ["context", "intent"] as const) {
      const h = setup();
      vi.mocked(h.host[stage]).mockResolvedValueOnce(undefined);
      await h.coordinator.trigger("manual");
      expect(h.host.present).not.toHaveBeenCalled();
    }
  });
  it("navigates to the validated edit and permits acceptance at the new cursor", async () => {
    const h = setup();
    await h.coordinator.trigger("manual");
    expect(h.coordinator.navigate()).toBe(true);
    expect(h.host.reveal).toHaveBeenCalledWith(6);
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(edit, expect.objectContaining({ cursor: 6 }));
  });
  it("rejects navigation when reveal changes other identity", async () => {
    const h = setup();
    await h.coordinator.trigger("manual");
    vi.mocked(h.host.reveal).mockImplementation(() => h.set({ ...h.get(), version: 2 }));
    expect(h.coordinator.navigate()).toBe(false);
    expect(await h.coordinator.accept()).toBe(false);
  });
  it("rejects navigation when the snapshot changed before the request", async () => {
    const h = setup();
    await h.coordinator.trigger("manual");
    h.set({ ...h.get(), cursor: 4, selection: { start: 4, end: 4 } });
    expect(h.coordinator.navigate()).toBe(false);
    expect(h.host.reveal).not.toHaveBeenCalled();
    expect(await h.coordinator.accept()).toBe(false);
  });
  it.each([-1, 0.5, 4, 12])("rejects navigation to unrelated offset %s", async (offset) => {
    const h = setup();
    await h.coordinator.trigger("manual");
    expect(h.coordinator.navigate(offset)).toBe(false);
    expect(h.host.reveal).not.toHaveBeenCalled();
    expect(await h.coordinator.accept()).toBe(false);
  });
  it("rechecks after synchronous present and clear mutations", async () => {
    const h = setup();
    vi.mocked(h.host.present).mockImplementationOnce(() => h.set({ ...h.get(), version: 2 }));
    await h.coordinator.trigger("manual");
    expect(await h.coordinator.accept()).toBe(false);
    await h.coordinator.trigger("manual");
    vi.mocked(h.host.clear).mockImplementationOnce(() => h.set({ ...h.get(), version: 3 }));
    expect(await h.coordinator.accept()).toBe(false);
    expect(h.host.apply).not.toHaveBeenCalled();
  });
  it("defaults context-exit triggering off and debounces the enabled delay", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.coordinator.contextExited();
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.host.context).not.toHaveBeenCalled();
    h.host.contextExitDelay = 1500;
    h.coordinator.contextExited();
    await vi.advanceTimersByTimeAsync(1000);
    h.coordinator.contextExited();
    await vi.advanceTimersByTimeAsync(1499);
    expect(h.host.context).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.host.context).toHaveBeenCalledTimes(1);
  });
  it("invalidates delayed work and disposal blocks subsequent work", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.host.contextExitDelay = 1500;
    h.coordinator.contextExited();
    h.set({ ...h.get(), version: 2 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.host.context).not.toHaveBeenCalled();
    h.coordinator.contextExited();
    h.coordinator.dispose();
    await vi.advanceTimersByTimeAsync(1500);
    await h.coordinator.trigger("manual");
    expect(h.host.context).not.toHaveBeenCalled();
    expect(h.coordinator.navigate()).toBe(false);
  });
  it("captures immutable snapshots even when a host mutates its object", async () => {
    const h = setup();
    const pending = deferred<string>();
    const entered = deferred<void>();
    vi.mocked(h.host.context).mockImplementationOnce((snapshot) => {
      expect(Object.isFrozen(snapshot)).toBe(true);
      entered.resolve();
      return pending.promise;
    });
    const work = h.coordinator.trigger("manual");
    await entered.promise;
    const mutable = h.get() as { version: number };
    mutable.version = 2;
    pending.resolve("context");
    await work;
    expect(h.host.present).not.toHaveBeenCalled();
  });
  it("forwards trigger kind and lets the host reject an atomic apply", async () => {
    const h = setup();
    vi.mocked(h.host.apply).mockReturnValueOnce(false);
    await h.coordinator.trigger("manual");
    expect(h.host.intent).toHaveBeenCalledWith(
      "context",
      "history",
      expect.anything(),
      "manual",
      expect.anything(),
    );
    expect(await h.coordinator.accept()).toBe(false);
    expect(await h.coordinator.accept()).toBe(false);
  });
  it("supports the default enabled context-exit delay and cancels it on invalidate", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.host.contextExitDelay = true;
    h.coordinator.contextExited();
    h.coordinator.invalidate();
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.host.context).not.toHaveBeenCalled();
    h.coordinator.contextExited();
    await vi.advanceTimersByTimeAsync(1499);
    expect(h.host.context).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.host.intent).toHaveBeenCalledWith(
      "context",
      "history",
      expect.anything(),
      "automatic",
      expect.anything(),
    );
  });
  it("awaits atomic apply and handles delayed rejection", async () => {
    const h = setup();
    const result = deferred<boolean>();
    vi.mocked(h.host.apply).mockReturnValueOnce(result.promise);
    await h.coordinator.trigger("manual");
    const accepted = h.coordinator.accept();
    expect(h.host.apply).toHaveBeenCalledWith(edit, expect.objectContaining({ version: 1 }));
    h.set({ ...h.get(), version: 2 });
    result.resolve(false);
    expect(await accepted).toBe(false);
    await h.coordinator.trigger("manual");
    vi.mocked(h.host.apply).mockRejectedValueOnce(new Error("apply failed"));
    expect(await h.coordinator.accept()).toBe(false);
  });
  it("clears a preview when initial presentation throws or invalidates reentrantly", async () => {
    for (const action of ["throw", "invalidate"] as const) {
      const h = setup();
      vi.mocked(h.host.present).mockImplementationOnce(() => {
        if (action === "throw") throw new Error("presentation failed");
        h.coordinator.invalidate();
      });
      await h.coordinator.trigger("manual");
      expect(h.host.clear).toHaveBeenCalled();
      expect(await h.coordinator.accept()).toBe(false);
    }
  });
  it("rejects navigation when re-presentation throws or invalidates", async () => {
    for (const action of ["throw", "invalidate", "change"] as const) {
      const h = setup();
      await h.coordinator.trigger("manual");
      vi.mocked(h.host.present).mockImplementationOnce(() => {
        if (action === "throw") throw new Error("presentation failed");
        if (action === "invalidate") h.coordinator.invalidate();
        if (action === "change") h.set({ ...h.get(), version: 2 });
      });
      expect(h.coordinator.navigate()).toBe(false);
      expect(await h.coordinator.accept()).toBe(false);
    }
  });
  it("does not schedule context-exit work for an ineligible editor", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.host.contextExitDelay = true;
    h.set({ ...h.get(), focused: false });
    h.coordinator.contextExited();
    h.set(initial());
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.host.context).not.toHaveBeenCalled();
  });
  it("reuses a current preview and replaces it when the document changes", async () => {
    const h = setup();
    await h.coordinator.trigger("automatic");
    await h.coordinator.trigger("manual");
    expect(h.host.request).toHaveBeenCalledTimes(1);
    expect(h.host.present).toHaveBeenCalledTimes(1);
    expect(h.host.clear).not.toHaveBeenCalled();

    h.set({ ...h.get(), version: 2 });
    await h.coordinator.trigger("manual");
    expect(h.host.clear).toHaveBeenCalledTimes(1);
    expect(h.host.request).toHaveBeenCalledTimes(2);
    expect(h.host.present).toHaveBeenLastCalledWith(edit, expect.objectContaining({ version: 2 }));
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(edit, expect.objectContaining({ version: 2 }));
  });
  it("discards work if the host mutates the selection object during an await", async () => {
    const h = setup();
    const pending = deferred<string>();
    const entered = deferred<void>();
    vi.mocked(h.host.context).mockImplementationOnce(() => {
      entered.resolve();
      return pending.promise;
    });
    const work = h.coordinator.trigger("automatic");
    await entered.promise;
    (h.get().selection as { start: number }).start = 4;
    pending.resolve("context");
    await work;
    expect(h.host.present).not.toHaveBeenCalled();
  });
  it("discards work when the active snapshot disappears during an await", async () => {
    const h = setup();
    const pending = deferred<string>();
    const entered = deferred<void>();
    vi.mocked(h.host.context).mockImplementationOnce(() => {
      entered.resolve();
      return pending.promise;
    });
    const work = h.coordinator.trigger("automatic");
    await entered.promise;
    h.set(undefined);
    pending.resolve("context");
    await work;
    expect(h.host.present).not.toHaveBeenCalled();
  });
  it("coalesces equivalent fresh selection objects by value", async () => {
    const h = setup();
    const pending = deferred<string>();
    const entered = deferred<void>();
    vi.mocked(h.host.context).mockImplementationOnce(() => {
      entered.resolve();
      return pending.promise;
    });
    const work = h.coordinator.trigger("automatic");
    await entered.promise;
    h.set({ ...h.get(), selection: { start: 5, end: 5 } });
    expect(h.coordinator.trigger("manual")).toBe(work);
    pending.resolve("context");
    await work;
    expect(h.host.present).toHaveBeenCalledTimes(1);
  });
});
