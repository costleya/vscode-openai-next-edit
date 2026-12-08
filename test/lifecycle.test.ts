import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createForegroundCoordinator,
  isForegroundEligible,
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

describe("foreground eligibility guard", () => {
  it("narrows an existing eligible snapshot and rejects a missing snapshot", () => {
    const missing: ForegroundSnapshot | undefined = undefined;
    expect(isForegroundEligible(missing)).toBe(false);
    const current: ForegroundSnapshot | undefined = initial();
    if (isForegroundEligible(current)) {
      expect(current.uri).toBe("file:///a.ts");
    } else {
      throw new Error("Expected an eligible snapshot");
    }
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
    { version: Number.MAX_SAFE_INTEGER + 1 },
    { cursor: -1 },
    { cursor: 12 },
    { cursor: 0.5 },
    { selection: { start: -1, end: 5 } },
    { selection: { start: 6, end: 5 } },
    { selection: { start: 0.5, end: 5 } },
    { selection: { start: 5, end: 12 } },
    { selection: { start: 5, end: 5.5 } },
  ])("rejects %o and accepts the restored snapshot", (change) => {
    const snapshot = { ...initial(), ...change };
    expect(isForegroundEligible(snapshot)).toBe(false);
    expect(isForegroundEligible({ ...snapshot, ...initial() })).toBe(true);
  });
});

describe("foreground coordinator", () => {
  it("waits for the latest typing batch before presenting a retained continuation", async () => {
    const h = setup();
    const pending = deferred<typeof edit>();
    const started = deferred<void>();
    h.host.typing = {
      allows: () => true,
      current: () => true,
      retry: vi.fn(),
      transfer: vi.fn(),
      expired: vi.fn(),
    };
    vi.mocked(h.host.request).mockImplementation(() => {
      started.resolve();
      return pending.promise;
    });
    const work = h.coordinator.trigger("manual");
    await started.promise;
    const first = {
      ...h.get(),
      version: 2,
      text: "helloX world",
      cursor: 6,
      selection: { start: 6, end: 6 },
    };
    expect(h.coordinator.typing(first, [{ start: 5, end: 5, text: "X" }], h.get())).toBe(true);
    pending.resolve({ start: 5, end: 5, text: "XYZ" });
    await Promise.resolve();
    const second = {
      ...first,
      version: 3,
      text: "helloXY world",
      cursor: 7,
      selection: { start: 7, end: 7 },
    };
    expect(h.coordinator.typing(second, [{ start: 6, end: 6, text: "Y" }], first)).toBe(true);
    h.set(second);
    expect(h.coordinator.typingSelection()).toBe(true);
    await work;
    expect(h.host.present).toHaveBeenCalledWith(
      { start: 7, end: 7, text: "Z" },
      expect.objectContaining({ version: 3 }),
    );
  });

  it("rechecks the live snapshot when a typing notification races with a request result", async () => {
    const h = setup();
    const pending = deferred<typeof edit>();
    const started = deferred<void>();
    h.host.typing = {
      allows: () => true,
      current: () => true,
      retry: vi.fn(),
      transfer: vi.fn(),
      expired: vi.fn(),
    };
    vi.mocked(h.host.request).mockImplementation(() => {
      started.resolve();
      return pending.promise;
    });
    const work = h.coordinator.trigger("manual");
    await started.promise;
    const origin = h.get();
    const next = {
      ...origin,
      version: 2,
      text: "helloX world",
      cursor: 6,
      selection: { start: 6, end: 6 },
    };
    expect(h.coordinator.typing(next, [{ start: 5, end: 5, text: "X" }], next)).toBe(true);
    h.set(next);
    let reads = 0;
    vi.spyOn(h.host, "snapshot").mockImplementation(() => {
      reads += 1;
      return reads === 2 ? origin : next;
    });
    pending.resolve({ start: 5, end: 5, text: "XYZ" });
    await work;

    expect(h.host.present).toHaveBeenCalledWith(
      { start: 6, end: 6, text: "YZ" },
      expect.objectContaining({ version: 2 }),
    );
  });

  it("stops a typing continuation after snapshot inspection reentrantly invalidates it", async () => {
    const h = setup();
    const pending = deferred<typeof edit>();
    const started = deferred<void>();
    h.host.typing = {
      allows: () => true,
      current: () => true,
      retry: vi.fn(),
      transfer: vi.fn(),
      expired: vi.fn(),
    };
    vi.mocked(h.host.request).mockImplementation(() => {
      started.resolve();
      return pending.promise;
    });
    const work = h.coordinator.trigger("manual");
    await started.promise;
    const origin = h.get();
    const next = {
      ...origin,
      version: 2,
      text: "helloX world",
      cursor: 6,
      selection: { start: 6, end: 6 },
    };
    expect(h.coordinator.typing(next, [{ start: 5, end: 5, text: "X" }], next)).toBe(true);
    h.set(next);
    let reads = 0;
    vi.spyOn(h.host, "snapshot").mockImplementation(() => {
      reads += 1;
      if (reads === 2) {
        h.coordinator.dispose();
        return origin;
      }
      return next;
    });
    pending.resolve({ start: 5, end: 5, text: "XYZ" });
    await work;

    expect(reads).toBe(2);
    expect(h.host.present).not.toHaveBeenCalled();
  });

  it("revalidates a retained continuation when typing advances during validation", async () => {
    const h = setup();
    const validation = deferred<typeof edit>();
    const entered = deferred<void>();
    h.host.typing = {
      allows: () => true,
      current: () => true,
      retry: vi.fn(),
      transfer: vi.fn(),
      expired: vi.fn(),
    };
    h.host.validate = vi.fn();
    vi.mocked(h.host.request).mockResolvedValueOnce({ start: 5, end: 5, text: "XYZ" });
    vi.mocked(h.host.validate).mockImplementationOnce(() => {
      entered.resolve();
      return validation.promise;
    });
    vi.mocked(h.host.validate).mockResolvedValueOnce({ start: 6, end: 6, text: "YZ" });

    const work = h.coordinator.trigger("manual");
    await entered.promise;
    const next = {
      ...h.get(),
      version: 2,
      text: "helloX world",
      cursor: 6,
      selection: { start: 6, end: 6 },
    };
    expect(h.coordinator.typing(next, [{ start: 5, end: 5, text: "X" }], next)).toBe(true);
    h.set(next);
    validation.resolve(edit);
    await work;

    expect(h.host.validate).toHaveBeenCalledTimes(2);
    expect(h.host.typing.transfer).toHaveBeenCalledWith(
      expect.objectContaining({ version: 1 }),
      next,
    );
    expect(h.host.present).toHaveBeenCalledWith(
      { start: 6, end: 6, text: "YZ" },
      expect.objectContaining({ version: 2 }),
    );
  });

  it("drops a retained continuation when its typing context changes during validation", async () => {
    const h = setup();
    const validation = deferred<typeof edit>();
    const entered = deferred<void>();
    const current = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    h.host.typing = {
      allows: () => true,
      current,
      retry: vi.fn(),
      transfer: vi.fn(),
      expired: vi.fn(),
    };
    h.host.validate = vi.fn();
    vi.mocked(h.host.request).mockResolvedValueOnce({ start: 5, end: 5, text: "XYZ" });
    vi.mocked(h.host.validate).mockImplementationOnce(() => {
      entered.resolve();
      return validation.promise;
    });
    vi.mocked(h.host.validate).mockResolvedValueOnce(edit);

    const work = h.coordinator.trigger("manual");
    await entered.promise;
    const next = {
      ...h.get(),
      version: 2,
      text: "helloX world",
      cursor: 6,
      selection: { start: 6, end: 6 },
    };
    expect(h.coordinator.typing(next, [{ start: 5, end: 5, text: "X" }], next)).toBe(true);
    h.set(next);
    validation.resolve(edit);
    await work;

    expect(current).toHaveBeenCalledTimes(2);
    expect(h.host.present).not.toHaveBeenCalled();
  });

  it("does not present a continuation when the editor changes during its second validation", async () => {
    const h = setup();
    const firstValidation = deferred<typeof edit>();
    const firstEntered = deferred<void>();
    const secondValidation = deferred<typeof edit>();
    const secondEntered = deferred<void>();
    h.host.typing = {
      allows: () => true,
      current: () => true,
      retry: vi.fn(),
      transfer: vi.fn(),
      expired: vi.fn(),
    };
    h.host.validate = vi.fn();
    vi.mocked(h.host.request).mockResolvedValueOnce({ start: 5, end: 5, text: "XYZ" });
    vi.mocked(h.host.validate)
      .mockImplementationOnce(() => {
        firstEntered.resolve();
        return firstValidation.promise;
      })
      .mockImplementationOnce(() => {
        secondEntered.resolve();
        return secondValidation.promise;
      });

    const work = h.coordinator.trigger("manual");
    await firstEntered.promise;
    const next = {
      ...h.get(),
      version: 2,
      text: "helloX world",
      cursor: 6,
      selection: { start: 6, end: 6 },
    };
    expect(h.coordinator.typing(next, [{ start: 5, end: 5, text: "X" }], next)).toBe(true);
    h.set(next);
    firstValidation.resolve(edit);
    await secondEntered.promise;
    h.set({ ...next, version: 3 });
    secondValidation.resolve(edit);
    await work;

    expect(h.host.validate).toHaveBeenCalledTimes(2);
    expect(h.host.present).not.toHaveBeenCalled();
  });

  it("retries a retained continuation after validation rejects it", async () => {
    const h = setup();
    const entered = deferred<void>();
    const validation = deferred<typeof edit | undefined>();
    h.host.typing = {
      allows: () => true,
      current: () => true,
      retry: vi.fn(),
      transfer: vi.fn(),
      expired: vi.fn(),
    };
    h.host.validate = vi.fn();
    vi.mocked(h.host.request).mockResolvedValueOnce({ start: 5, end: 5, text: "XYZ" });
    vi.mocked(h.host.validate).mockImplementationOnce(() => {
      entered.resolve();
      return validation.promise;
    });
    const work = h.coordinator.trigger("manual");
    await entered.promise;
    const next = {
      ...h.get(),
      version: 2,
      text: "helloX world",
      cursor: 6,
      selection: { start: 6, end: 6 },
    };
    expect(h.coordinator.typing(next, [{ start: 5, end: 5, text: "X" }], next)).toBe(true);
    h.set(next);
    validation.resolve(undefined);
    await work;

    expect(h.host.typing.retry).toHaveBeenCalledTimes(1);
    expect(h.host.present).not.toHaveBeenCalled();
  });

  it("retries a malformed validated continuation after local typing", async () => {
    const h = setup();
    const pending = deferred<typeof edit>();
    const started = deferred<void>();
    h.host.typing = {
      allows: () => true,
      current: () => true,
      retry: vi.fn(),
      transfer: vi.fn(),
      expired: vi.fn(),
    };
    h.host.validate = vi.fn(async () => ({ start: -1, end: 0, text: "" }));
    vi.mocked(h.host.request).mockImplementation(() => {
      started.resolve();
      return pending.promise;
    });
    const work = h.coordinator.trigger("manual");
    await started.promise;
    const next = {
      ...h.get(),
      version: 2,
      text: "helloX world",
      cursor: 6,
      selection: { start: 6, end: 6 },
    };
    expect(h.coordinator.typing(next, [{ start: 5, end: 5, text: "X" }], next)).toBe(true);
    h.set(next);
    pending.resolve({ start: 5, end: 5, text: "XYZ" });
    await work;

    expect(h.host.typing.retry).toHaveBeenCalledTimes(1);
    expect(h.host.present).not.toHaveBeenCalled();
  });

  it("rejects a malformed validation result when no typing continuation exists", async () => {
    const h = setup();
    h.host.validate = vi.fn(async () => ({ start: -1, end: 0, text: "" }));

    await h.coordinator.trigger("manual");

    expect(h.host.validate).toHaveBeenCalledWith(
      edit,
      expect.objectContaining({ version: 1 }),
      expect.objectContaining({ version: 1 }),
      expect.any(AbortSignal),
    );
    expect(h.host.present).not.toHaveBeenCalled();
  });

  it("discards an edit when its validation finishes after the request is invalidated", async () => {
    const h = setup();
    const entered = deferred<void>();
    const validation = deferred<typeof edit>();
    h.host.validate = vi.fn();
    vi.mocked(h.host.validate).mockImplementationOnce(() => {
      entered.resolve();
      return validation.promise;
    });
    const work = h.coordinator.trigger("manual");
    await entered.promise;
    h.coordinator.invalidate();
    validation.resolve(edit);
    await work;
    expect(h.host.present).not.toHaveBeenCalled();
  });

  it("rejects a validation result after its source snapshot changes", async () => {
    const h = setup();
    const entered = deferred<void>();
    const validation = deferred<typeof edit>();
    h.host.validate = vi.fn();
    vi.mocked(h.host.validate).mockImplementationOnce(() => {
      entered.resolve();
      return validation.promise;
    });
    const work = h.coordinator.trigger("manual");
    await entered.promise;
    h.set({ ...h.get(), version: 2 });
    validation.resolve(edit);
    await work;
    expect(h.host.present).not.toHaveBeenCalled();
  });

  it("rejects typing without an active continuation or with a non-insertion change", async () => {
    const h = setup();
    const next = {
      ...h.get(),
      version: 2,
      text: "helloX world",
      cursor: 6,
      selection: { start: 6, end: 6 },
    };
    expect(h.coordinator.typing(next, [{ start: 5, end: 5, text: "X" }], next)).toBe(false);
    const pending = deferred<typeof edit>();
    const started = deferred<void>();
    h.host.typing = {
      allows: () => true,
      current: () => true,
      retry: vi.fn(),
      transfer: vi.fn(),
      expired: vi.fn(),
    };
    vi.mocked(h.host.request).mockImplementation(() => {
      started.resolve();
      return pending.promise;
    });
    const work = h.coordinator.trigger("manual");
    await started.promise;
    expect(h.coordinator.typing(next, [{ start: 4, end: 5, text: "X" }], next)).toBe(false);
    h.coordinator.invalidate();
    pending.resolve(edit);
    await work;
    expect(h.host.present).not.toHaveBeenCalled();
  });

  it.each(["snapshot", "context"] as const)(
    "does not present a retained continuation when its %s becomes stale",
    async (stale) => {
      const h = setup();
      const pending = deferred<typeof edit>();
      const started = deferred<void>();
      h.host.typing = {
        allows: () => true,
        current: () => stale !== "context",
        retry: vi.fn(),
        transfer: vi.fn(),
        expired: vi.fn(),
      };
      vi.mocked(h.host.request).mockImplementation(() => {
        started.resolve();
        return pending.promise;
      });
      const work = h.coordinator.trigger("manual");
      await started.promise;
      const next = {
        ...h.get(),
        version: 2,
        text: "helloX world",
        cursor: 6,
        selection: { start: 6, end: 6 },
      };
      expect(h.coordinator.typing(next, [{ start: 5, end: 5, text: "X" }], next)).toBe(true);
      h.set(stale === "snapshot" ? { ...next, cursor: 0, selection: { start: 0, end: 0 } } : next);
      pending.resolve({ start: 5, end: 5, text: "XYZ" });
      await work;
      expect(h.host.present).not.toHaveBeenCalled();
    },
  );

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
    const entered = deferred<AbortSignal>();
    vi.mocked(h.host.request).mockImplementationOnce((_intent, _snapshot, signal) => {
      entered.resolve(signal);
      return first.promise;
    });
    const old = h.coordinator.trigger("automatic");
    expect(h.coordinator.trigger("manual")).toBe(old);
    const signal = await entered.promise;
    h.set({ ...h.get(), version: 2, text: "hello there" });
    await h.coordinator.trigger("automatic");
    expect(signal.aborted).toBe(true);
    first.resolve(edit);
    await old;
    expect(h.host.present).toHaveBeenCalledTimes(1);
    expect(h.host.present).toHaveBeenCalledWith(edit, expect.objectContaining({ version: 2 }));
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
  it("schedules the maximum context-exit delay exactly and rejects a larger delay", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.host.contextExitDelay = 2_147_483_647;
    h.coordinator.contextExited();
    await vi.advanceTimersByTimeAsync(2_147_483_646);
    expect(h.host.context).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.host.context).toHaveBeenCalledTimes(1);

    const invalid = setup();
    invalid.host.contextExitDelay = 2_147_483_648;
    invalid.coordinator.contextExited();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2_147_483_647);
    expect(invalid.host.context).not.toHaveBeenCalled();
  });
  it("publishes a current edit without fetching and accepts an immutable copy", async () => {
    const h = setup();
    const snapshot = { ...h.get() };
    const published = { ...edit };
    expect(h.coordinator.publish(snapshot, published)).toBe(true);
    expect(h.host.context).not.toHaveBeenCalled();
    expect(h.host.history).not.toHaveBeenCalled();
    expect(h.host.intent).not.toHaveBeenCalled();
    expect(h.host.request).not.toHaveBeenCalled();
    published.text = "changed";
    snapshot.version = 99;
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(edit, expect.objectContaining({ version: 1 }));
  });
  it("rejects stale, ineligible, and invalid publications without replacing a valid preview", async () => {
    const h = setup();
    expect(h.coordinator.publish(h.get(), edit)).toBe(true);
    for (const [snapshot, candidate] of [
      [{ ...h.get(), version: 2 }, edit],
      [{ ...h.get(), focused: false }, edit],
      [h.get(), { ...edit, end: 100 }],
    ] as const) {
      expect(h.coordinator.publish(snapshot, candidate)).toBe(false);
    }
    expect(h.host.present).toHaveBeenCalledTimes(1);
    expect(h.host.clear).not.toHaveBeenCalled();
    expect(await h.coordinator.accept()).toBe(true);
  });
  it("cancels queued and in-flight requests when publishing a valid edit", async () => {
    const queued = setup();
    const work = queued.coordinator.trigger("automatic");
    expect(queued.coordinator.publish(queued.get(), edit)).toBe(true);
    await work;
    expect(queued.host.context).not.toHaveBeenCalled();
    expect(queued.host.present).toHaveBeenCalledTimes(1);

    const h = setup();
    const pending = deferred<typeof edit>();
    const entered = deferred<AbortSignal>();
    vi.mocked(h.host.request).mockImplementationOnce((_intent, _snapshot, signal) => {
      entered.resolve(signal);
      return pending.promise;
    });
    const old = h.coordinator.trigger("automatic");
    const signal = await entered.promise;
    expect(h.coordinator.publish(h.get(), edit)).toBe(true);
    expect(signal.aborted).toBe(true);
    pending.resolve({ ...edit, text: "late" });
    await old;
    expect(h.host.present).toHaveBeenCalledTimes(1);
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(edit, expect.anything());
  });
  it("preserves a publication made by an abort listener while superseding a request", async () => {
    const h = setup();
    const pending = deferred<typeof edit>();
    const entered = deferred<AbortSignal>();
    const newer = { ...edit, text: "newer" };
    vi.mocked(h.host.request).mockImplementationOnce((_intent, _snapshot, signal) => {
      entered.resolve(signal);
      return pending.promise;
    });
    const old = h.coordinator.trigger("automatic");
    const signal = await entered.promise;
    let published = false;
    signal.addEventListener("abort", () => {
      published = h.coordinator.publish(h.get(), newer);
    });
    h.set({ ...h.get(), version: 2 });
    await h.coordinator.trigger("manual");
    pending.resolve(edit);
    await old;
    expect(published).toBe(true);
    expect(h.host.request).toHaveBeenCalledTimes(1);
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(newer, expect.objectContaining({ version: 2 }));
  });
  it("preserves a publication made while clearing a stale preview on trigger", async () => {
    const h = setup();
    const newer = { ...edit, text: "newer" };
    expect(h.coordinator.publish(h.get(), edit)).toBe(true);
    let published = false;
    vi.mocked(h.host.clear).mockImplementationOnce(() => {
      published = h.coordinator.publish(h.get(), newer);
    });
    h.set({ ...h.get(), version: 2 });
    await h.coordinator.trigger("manual");
    expect(published).toBe(true);
    expect(h.host.request).not.toHaveBeenCalled();
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(newer, expect.objectContaining({ version: 2 }));
  });
  it("navigates a published edit and rejects reentrant or failed presentation", async () => {
    const h = setup();
    expect(h.coordinator.publish(h.get(), edit)).toBe(true);
    expect(h.coordinator.navigate()).toBe(true);
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(
      edit,
      expect.objectContaining({ cursor: edit.start }),
    );
    for (const action of ["invalidate", "change", "throw"] as const) {
      const next = setup();
      vi.mocked(next.host.present).mockImplementationOnce(() => {
        if (action === "invalidate") next.coordinator.invalidate();
        if (action === "change") next.set({ ...next.get(), version: 2 });
        if (action === "throw") throw new Error("failed");
      });
      expect(next.coordinator.publish(next.get(), edit)).toBe(false);
      expect(await next.coordinator.accept()).toBe(false);
    }
  });
  it.each(["publish", "request"] as const)(
    "discards a %s preview if the post-presentation snapshot throws",
    async (path) => {
      const h = setup();
      vi.mocked(h.host.present).mockImplementationOnce(() => {
        vi.spyOn(h.host, "snapshot").mockImplementationOnce(() => {
          throw new Error("snapshot failed");
        });
      });
      if (path === "publish") {
        expect(h.coordinator.publish(h.get(), edit)).toBe(false);
      } else {
        await h.coordinator.trigger("manual");
      }
      expect(h.host.present).toHaveBeenCalledTimes(1);
      expect(await h.coordinator.accept()).toBe(false);
      expect(h.host.apply).not.toHaveBeenCalled();
    },
  );
  it("leaves in-flight work running when a publication is invalid", async () => {
    const h = setup();
    const pending = deferred<typeof edit>();
    const entered = deferred<AbortSignal>();
    vi.mocked(h.host.request).mockImplementationOnce((_intent, _snapshot, signal) => {
      entered.resolve(signal);
      return pending.promise;
    });
    const work = h.coordinator.trigger("automatic");
    const signal = await entered.promise;
    expect(h.coordinator.publish({ ...h.get(), credentialRevision: 2 }, edit)).toBe(false);
    expect(signal.aborted).toBe(false);
    pending.resolve(edit);
    await work;
    expect(h.host.present).toHaveBeenCalledTimes(1);
    expect(await h.coordinator.accept()).toBe(true);
  });
  it("rejects replacement when clearing the old presentation fails", async () => {
    const h = setup();
    expect(h.coordinator.publish(h.get(), edit)).toBe(true);
    vi.mocked(h.host.clear).mockImplementationOnce(() => {
      throw new Error("clear failed");
    });
    expect(h.coordinator.publish(h.get(), { ...edit, text: "replacement" })).toBe(false);
    expect(h.host.present).toHaveBeenCalledTimes(1);
    expect(await h.coordinator.accept()).toBe(false);
  });
  it("retains a newer publication started while clearing an old preview", async () => {
    const h = setup();
    const newer = { ...edit, text: "newer" };
    expect(h.coordinator.publish(h.get(), edit)).toBe(true);
    vi.mocked(h.host.clear).mockImplementationOnce(() => {
      expect(h.coordinator.publish(h.get(), newer)).toBe(true);
    });
    expect(h.coordinator.publish(h.get(), { ...edit, text: "older" })).toBe(false);
    expect(h.host.present).toHaveBeenCalledTimes(2);
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(newer, expect.anything());
  });
  it("preserves a newer publication made reentrantly during navigation reveal", async () => {
    const h = setup();
    const newer = { ...edit, text: "newer" };
    expect(h.coordinator.publish(h.get(), edit)).toBe(true);
    vi.mocked(h.host.reveal).mockImplementationOnce((offset) => {
      h.set({ ...h.get(), cursor: offset, selection: { start: offset, end: offset } });
      expect(h.coordinator.publish(h.get(), newer)).toBe(true);
    });
    expect(h.coordinator.navigate()).toBe(false);
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(
      newer,
      expect.objectContaining({ cursor: edit.start }),
    );
  });
  it("preserves a newer publication if navigation presentation then throws", async () => {
    const h = setup();
    const newer = { ...edit, text: "newer" };
    expect(h.coordinator.publish(h.get(), edit)).toBe(true);
    vi.mocked(h.host.present).mockImplementationOnce(() => {
      expect(h.coordinator.publish(h.get(), newer)).toBe(true);
      throw new Error("old presentation failed");
    });
    expect(h.coordinator.navigate()).toBe(false);
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(
      newer,
      expect.objectContaining({ cursor: edit.start }),
    );
  });
  it("defaults the post-apply cursor to the end of inserted text", async () => {
    const h = setup();
    vi.mocked(h.host.request).mockResolvedValueOnce({ start: 6, end: 11, text: "new" });
    await h.coordinator.trigger("manual");
    expect(h.host.present).toHaveBeenCalledWith(
      { start: 6, end: 11, text: "new" },
      expect.anything(),
    );
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(
      { start: 6, end: 11, text: "new" },
      expect.anything(),
    );
  });
  it("preserves an explicit resulting-document cursor through publication and navigation", async () => {
    const h = setup();
    const candidate = { ...edit, text: "replacement", postApplyCursor: 8 };
    expect(h.coordinator.publish(h.get(), candidate)).toBe(true);
    expect(h.coordinator.navigate()).toBe(true);
    expect(await h.coordinator.accept()).toBe(true);
    expect(h.host.apply).toHaveBeenCalledWith(candidate, expect.objectContaining({ cursor: 6 }));
  });
  it("rejects invalid post-apply positions and UTF-16 or CRLF splits in the resulting document", async () => {
    const h = setup();
    const cases = [
      { start: 6, end: 11, text: "x", postApplyCursor: -1 },
      { start: 6, end: 11, text: "x", postApplyCursor: 8 },
      { start: 6, end: 11, text: "x", postApplyCursor: 6.5 },
      { start: 6, end: 11, text: "x", postApplyCursor: NaN },
      { start: 6, end: 11, text: "x", postApplyCursor: Number.MAX_SAFE_INTEGER + 1 },
      { start: 6, end: 11, text: "😀", postApplyCursor: 7 },
      { start: 6, end: 11, text: "\r\n", postApplyCursor: 7 },
    ];
    for (const candidate of cases) {
      expect(h.coordinator.publish(h.get(), candidate)).toBe(false);
    }
    h.set({ ...h.get(), text: "a😀b\r\nc", cursor: 0, selection: { start: 0, end: 0 } });
    for (const cursor of [2, 5]) {
      expect(
        h.coordinator.publish(h.get(), { start: 7, end: 7, text: "x", postApplyCursor: cursor }),
      ).toBe(false);
    }
    expect(h.host.present).not.toHaveBeenCalled();
  });
  it("allows valid resulting-document endpoints and propagates explicit request cursor", async () => {
    for (const cursor of [0, 7]) {
      const h = setup();
      const candidate = { start: 6, end: 11, text: "x", postApplyCursor: cursor };
      vi.mocked(h.host.request).mockResolvedValueOnce(candidate);
      await h.coordinator.trigger("manual");
      expect(await h.coordinator.accept()).toBe(true);
      expect(h.host.apply).toHaveBeenCalledWith(candidate, expect.anything());
    }
  });
  it("rejects the implicit cursor when insertion joins a surrogate pair or CRLF", () => {
    for (const [text, inserted] of [
      ["a\nb", "\r"],
      ["a\ude00b", "\ud83d"],
    ] as const) {
      const h = setup();
      h.set({ ...h.get(), text, cursor: 1, selection: { start: 1, end: 1 } });
      expect(h.coordinator.publish(h.get(), { start: 1, end: 1, text: inserted })).toBe(false);
      expect(h.host.present).not.toHaveBeenCalled();
    }
  });
});
