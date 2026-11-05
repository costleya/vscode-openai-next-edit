import { describe, expect, it, vi } from "vite-plus/test";
import {
  ACCEPTANCE_COMMANDS,
  ACCEPTANCE_CONTRIBUTIONS,
  createAcceptanceController,
  type AcceptanceHost,
} from "../../src/acceptance";
import { createForegroundCoordinator, type ForegroundSnapshot } from "../../src/lifecycle";

const initial = (): ForegroundSnapshot => ({
  editor: 1,
  uri: "file:///a.ts",
  version: 1,
  text: "call()",
  languageId: "typescript",
  cursor: 6,
  selection: { start: 6, end: 6 },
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
const edit = { start: 0, end: 6, text: "call(\n  value,\n)" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function setup() {
  let snapshot: ForegroundSnapshot | undefined = initial();
  const host: AcceptanceHost = {
    snapshot: () => snapshot,
    accept: vi.fn(() => {
      snapshot = { ...snapshot!, version: 2, text: edit.text };
      return { version: 2 };
    }),
    invalidate: vi.fn(),
    cancelSpeculative: vi.fn(),
    publishQueued: vi.fn(() => true),
    outcome: vi.fn(),
  };
  return {
    host,
    controller: createAcceptanceController(host),
    get: () => snapshot!,
    set: (value: ForegroundSnapshot | undefined) => {
      snapshot = value;
    },
  };
}

describe("acceptance controller", () => {
  it("accepts a preview when an equivalent snapshot has a newly allocated selection", async () => {
    const h = setup();
    const before = h.get();
    h.controller.observePreview(edit, before);
    h.set({ ...before, selection: { ...before.selection } });
    expect(await h.controller.accept()).toBe(true);
  });

  it("rejects a preview if the captured selection is mutated after observation", async () => {
    const h = setup();
    const before = h.get();
    h.controller.observePreview(edit, before);
    (before.selection as { start: number; end: number }).start = 5;
    expect(await h.controller.accept()).toBe(false);
    expect(h.host.accept).not.toHaveBeenCalled();
  });

  it("acknowledges an exact native edit once, records it, guards rewrites, and advances the queue", () => {
    const h = setup();
    const before = h.get();
    const token = h.controller.observePreview(edit, before)!;
    const after = {
      ...before,
      version: 2,
      text: edit.text,
      cursor: edit.text.length,
      selection: { start: edit.text.length, end: edit.text.length },
    };
    const next = { start: edit.text.length, end: edit.text.length, text: ";" };
    h.controller.enqueue(next, after);
    h.set(after);
    const event = { before, after, edit };
    expect(h.controller.acknowledgeNative(token, event)).toBe(true);
    expect(h.host.accept).not.toHaveBeenCalled();
    expect(h.host.outcome).toHaveBeenCalledExactlyOnceWith({
      kind: "accepted",
      record: {
        fileId: before.uri,
        beforeText: before.text,
        afterText: edit.text,
        kind: "assistant",
        changes: [{ offset: 0, removedText: "call()", insertedText: edit.text }],
      },
    });
    expect(h.controller.allowsAutomatic({ start: 0, end: 4, text: "other" }, after)).toBe(false);
    expect(h.host.publishQueued).toHaveBeenCalledExactlyOnceWith({ edit: next, snapshot: after });
    expect(h.controller.acknowledgeNative(token, event)).toBe(false);
    expect(h.host.outcome).toHaveBeenCalledOnce();
  });

  it.each(["before", "edit", "text", "version", "live"] as const)(
    "rejects native acknowledgement with mismatched %s evidence",
    (mismatch) => {
      const h = setup();
      const before = h.get();
      const token = h.controller.observePreview(edit, before)!;
      const after = {
        ...before,
        version: 2,
        text: edit.text,
        cursor: edit.text.length,
        selection: { start: edit.text.length, end: edit.text.length },
      };
      h.controller.enqueue({ start: edit.text.length, end: edit.text.length, text: ";" }, after);
      h.set(mismatch === "live" ? { ...after, cursor: 0 } : after);
      const evidence = {
        before: mismatch === "before" ? { ...before, version: 0 } : before,
        after:
          mismatch === "text"
            ? { ...after, text: "unrelated" }
            : mismatch === "version"
              ? { ...after, version: before.version }
              : after,
        edit: mismatch === "edit" ? { ...edit, text: "unrelated" } : edit,
      };
      expect(h.controller.acknowledgeNative(token, evidence)).toBe(false);
      expect(h.host.outcome).not.toHaveBeenCalled();
      expect(h.host.publishQueued).not.toHaveBeenCalled();
      expect(h.host.accept).not.toHaveBeenCalled();
      h.set(after);
      expect(h.controller.acknowledgeNative(token, { before, after, edit })).toBe(false);
      expect(h.host.cancelSpeculative).toHaveBeenCalledOnce();
    },
  );

  it("accepts a native edit at its custom cursor and preserves the next queued cursor", () => {
    const h = setup();
    const before = h.get();
    const custom = { ...edit, postApplyCursor: 5 };
    const token = h.controller.observePreview(custom, before)!;
    const after = {
      ...before,
      version: 2,
      text: edit.text,
      cursor: 5,
      selection: { start: 5, end: 5 },
    };
    const next = { start: edit.text.length, end: edit.text.length, text: ";", postApplyCursor: 3 };
    h.controller.enqueue(next, after);
    h.set(after);
    expect(h.controller.acknowledgeNative(token, { before, after, edit: custom })).toBe(true);
    expect(h.host.publishQueued).toHaveBeenCalledWith({ edit: next, snapshot: after });
  });

  it.each(["cursor", "selectionStart", "selectionEnd"] as const)(
    "rejects a native edit when %s differs from the target",
    (field) => {
      const h = setup();
      const before = h.get();
      const token = h.controller.observePreview(edit, before)!;
      const target = edit.text.length;
      const after = {
        ...before,
        version: 2,
        text: edit.text,
        cursor: field === "cursor" ? target - 1 : target,
        selection: {
          start: field === "selectionStart" ? target - 1 : target,
          end: field === "selectionEnd" ? target - 1 : target,
        },
      };
      h.set(after);
      expect(h.controller.acknowledgeNative(token, { before, after, edit })).toBe(false);
      expect(h.host.outcome).not.toHaveBeenCalled();
    },
  );

  it("ignores an obsolete native token without disturbing a newer preview", () => {
    const h = setup();
    const before = h.get();
    const old = h.controller.observePreview(edit, before)!;
    const current = h.controller.observePreview(edit, before)!;
    const after = {
      ...before,
      version: 2,
      text: edit.text,
      cursor: edit.text.length,
      selection: { start: edit.text.length, end: edit.text.length },
    };
    h.set(after);
    const evidence = { before, after, edit };
    expect(h.controller.acknowledgeNative(old, evidence)).toBe(false);
    expect(h.controller.acknowledgeNative(current, evidence)).toBe(true);
    expect(h.host.outcome).toHaveBeenCalledOnce();
  });

  it.each(["request becomes stale", "live snapshot conflicts"] as const)(
    "preserves the current native token when a guarded observation's %s",
    (scenario) => {
      const h = setup();
      const before = h.get();
      const token = h.controller.observePreview(edit, before)!;
      let current = true;
      vi.spyOn(h.host, "snapshot").mockImplementationOnce(() => {
        if (scenario === "request becomes stale") current = false;
        return scenario === "live snapshot conflicts" ? { ...before, version: 2 } : before;
      });

      expect(
        h.controller.observePreview({ ...edit, text: "new" }, before, () => current),
      ).toBeUndefined();

      const after = {
        ...before,
        version: 2,
        text: edit.text,
        cursor: edit.text.length,
        selection: { start: edit.text.length, end: edit.text.length },
      };
      h.set(after);
      expect(h.controller.acknowledgeNative(token, { before, after, edit })).toBe(true);
      expect(h.host.outcome).toHaveBeenCalledOnce();
    },
  );

  it("does not restore a preview invalidated while reading the live snapshot", async () => {
    const h = setup();
    const before = h.get();
    h.controller.observePreview(edit, before);
    vi.spyOn(h.host, "snapshot").mockImplementationOnce(() => {
      h.controller.invalidate();
      return before;
    });

    expect(h.controller.observePreview(edit, before, () => true)).toBeUndefined();
    expect(await h.controller.accept()).toBe(false);
    expect(h.host.accept).not.toHaveBeenCalled();
  });

  it("does not acknowledge a native event while explicit acceptance is pending", async () => {
    const h = setup();
    const pending = deferred<false | { version: number }>();
    vi.mocked(h.host.accept).mockReturnValueOnce(pending.promise);
    const before = h.get();
    const token = h.controller.observePreview(edit, before)!;
    const accepting = h.controller.accept();
    const after = {
      ...before,
      version: 2,
      text: edit.text,
      cursor: edit.text.length,
      selection: { start: edit.text.length, end: edit.text.length },
    };
    h.set(after);
    expect(h.controller.acknowledgeNative(token, { before, after, edit })).toBe(false);
    pending.resolve({ version: 2 });
    expect(await accepting).toBe(true);
    expect(h.host.outcome).toHaveBeenCalledOnce();
  });

  it.each([
    "cancel changes generation",
    "cancel throws",
    "cancel changes generation and throws",
    "snapshot throws",
    "snapshot changes generation and throws",
  ] as const)("handles native cleanup when %s without losing newer work", async (scenario) => {
    const h = setup();
    const before = h.get();
    const token = h.controller.observePreview(edit, before)!;
    const after = {
      ...before,
      version: 2,
      text: edit.text,
      cursor: edit.text.length,
      selection: { start: edit.text.length, end: edit.text.length },
    };
    const next = { start: edit.text.length, end: edit.text.length, text: "!" };
    const final = { ...after, version: 3, text: `${edit.text}!` };
    const queued = { start: final.text.length, end: final.text.length, text: ";" };
    const reentrant = scenario.includes("changes generation");
    const offerNewWork = () => {
      h.controller.invalidate();
      h.controller.observePreview(next, after);
      h.controller.enqueue(queued, final);
    };
    if (scenario.startsWith("cancel")) {
      vi.mocked(h.host.cancelSpeculative).mockImplementationOnce(() => {
        if (reentrant) offerNewWork();
        if (scenario.includes("throws")) throw new Error("cancel failed");
      });
    } else {
      const snapshot = h.host.snapshot;
      vi.spyOn(h.host, "snapshot")
        .mockImplementationOnce(snapshot)
        .mockImplementationOnce(() => {
          if (reentrant) offerNewWork();
          throw new Error("snapshot failed");
        });
    }
    h.controller.enqueue({ start: edit.text.length, end: edit.text.length, text: ";" }, after);
    h.set(after);
    expect(h.controller.acknowledgeNative(token, { before, after, edit })).toBe(true);
    if (scenario.startsWith("snapshot")) {
      expect(h.host.outcome).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "accepted",
          record: expect.objectContaining({ beforeText: before.text, afterText: edit.text }),
        }),
      );
      expect(h.controller.allowsAutomatic({ start: 0, end: 4, text: "other" }, after)).toBe(false);
    }
    if (reentrant) {
      vi.mocked(h.host.accept).mockImplementationOnce(() => {
        h.set(final);
        return { version: 3 };
      });
      expect(await h.controller.accept()).toBe(true);
      expect(h.host.publishQueued).toHaveBeenCalledWith({ edit: queued, snapshot: final });
    } else {
      expect(h.host.publishQueued).not.toHaveBeenCalled();
    }
  });

  it.each(["reobserve", "stale", "malformed"] as const)(
    "preserves queued work during a pending apply after a %s observation",
    async (observation) => {
      const h = setup();
      const before = h.get();
      const after = { ...before, version: 2, text: edit.text };
      const next = { start: edit.text.length, end: edit.text.length, text: ";" };
      const pending = deferred<false | { version: number }>();
      vi.mocked(h.host.accept).mockReturnValueOnce(pending.promise);
      h.controller.observePreview(edit, before);
      h.controller.enqueue(next, after);
      const accepting = h.controller.accept();
      h.controller.observePreview(
        observation === "malformed" ? { ...edit, start: -1 } : edit,
        observation === "stale" ? { ...before, version: 0 } : before,
      );
      h.set(after);
      pending.resolve({ version: 2 });
      expect(await accepting).toBe(true);
      expect(h.host.publishQueued).toHaveBeenCalledWith({ edit: next, snapshot: after });
    },
  );

  it.each([
    ["start", { ...edit, start: 1 }],
    ["end", { ...edit, end: 5 }],
    ["text", { ...edit, text: "different" }],
    ["cursor", { ...edit, postApplyCursor: 2 }],
  ] as const)(
    "retains a different %s preview on the same snapshot when a pending apply fails",
    async (_field, replacement) => {
      const h = setup();
      const before = h.get();
      const pending = deferred<false | { version: number }>();
      vi.mocked(h.host.accept)
        .mockReturnValueOnce(pending.promise)
        .mockReturnValueOnce({ version: 2 });
      h.controller.observePreview(edit, before);
      const first = h.controller.accept();
      expect(h.controller.observePreview(replacement, before)).toBeUndefined();
      pending.resolve(false);
      expect(await first).toBe(false);
      expect(await h.controller.accept()).toBe(true);
      expect(h.host.accept).toHaveBeenCalledTimes(2);
      expect(h.host.outcome).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "accepted",
          record: expect.objectContaining({
            afterText:
              before.text.slice(0, replacement.start) +
              replacement.text +
              before.text.slice(replacement.end),
          }),
        }),
      );
    },
  );

  it.each(["false", "rejected"] as const)(
    "preserves the parked preview queue after the first apply is %s",
    async (failure) => {
      const h = setup();
      const before = h.get();
      const replacement = { ...edit, text: "different" };
      const afterFirst = { ...before, version: 2, text: edit.text };
      const afterReplacement = { ...before, version: 2, text: replacement.text };
      const stale = { start: edit.text.length, end: edit.text.length, text: ";" };
      const next = { start: replacement.text.length, end: replacement.text.length, text: ";" };
      let resolve!: (value: false | { version: number }) => void;
      let reject!: (error: Error) => void;
      const pending = new Promise<false | { version: number }>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      vi.mocked(h.host.accept)
        .mockReturnValueOnce(pending)
        .mockImplementationOnce(() => {
          h.set(afterReplacement);
          return { version: 2 };
        });
      h.controller.observePreview(edit, before);
      h.controller.enqueue(stale, afterFirst);
      const first = h.controller.accept();
      h.controller.observePreview(replacement, before);
      h.controller.enqueue(next, afterReplacement);
      if (failure === "false") resolve(false);
      else reject(new Error("apply failed"));
      expect(await first).toBe(false);
      expect(await h.controller.accept()).toBe(true);
      expect(h.host.publishQueued).toHaveBeenCalledExactlyOnceWith({
        edit: next,
        snapshot: afterReplacement,
      });
    },
  );

  it("advances the queue when a different same-snapshot preview becomes stale after successful apply", async () => {
    const h = setup();
    const before = h.get();
    const after = { ...before, version: 2, text: edit.text };
    const next = { start: edit.text.length, end: edit.text.length, text: ";" };
    const pending = deferred<false | { version: number }>();
    vi.mocked(h.host.accept).mockReturnValueOnce(pending.promise);
    h.controller.observePreview(edit, before);
    h.controller.enqueue(next, after);
    const first = h.controller.accept();
    expect(h.controller.observePreview({ ...edit, text: "different" }, before)).toBeUndefined();
    h.set(after);
    pending.resolve({ version: 2 });
    expect(await first).toBe(true);
    expect(h.host.publishQueued).toHaveBeenCalledWith({ edit: next, snapshot: after });
  });

  it("ignores the old preview reobserved during native acceptance cleanup", () => {
    const h = setup();
    const before = h.get();
    const token = h.controller.observePreview(edit, before)!;
    const target = edit.text.length;
    const after = {
      ...before,
      version: 2,
      text: edit.text,
      cursor: target,
      selection: { start: target, end: target },
    };
    const next = { start: target, end: target, text: ";" };
    h.controller.enqueue(next, after);
    vi.mocked(h.host.cancelSpeculative).mockImplementationOnce(() => {
      h.set(before);
      expect(h.controller.observePreview(edit, before)).toBeUndefined();
      h.set(after);
    });
    h.set(after);
    expect(h.controller.acknowledgeNative(token, { before, after, edit })).toBe(true);
    expect(h.host.publishQueued).toHaveBeenCalledWith({ edit: next, snapshot: after });
  });

  it("prioritizes a genuinely newer preview over a pending acceptance queue", async () => {
    const h = setup();
    const before = h.get();
    const after = { ...before, version: 2, text: edit.text };
    const next = { start: edit.text.length, end: edit.text.length, text: ";" };
    const pending = deferred<false | { version: number }>();
    vi.mocked(h.host.accept).mockReturnValueOnce(pending.promise);
    h.controller.observePreview(edit, before);
    h.controller.enqueue(next, after);
    const accepting = h.controller.accept();
    h.set(after);
    expect(h.controller.observePreview(next, after)).toBeUndefined();
    pending.resolve({ version: 2 });
    expect(await accepting).toBe(true);
    expect(h.host.publishQueued).not.toHaveBeenCalled();
    vi.mocked(h.host.accept).mockImplementationOnce(() => {
      h.set({ ...after, version: 3, text: `${edit.text};` });
      return { version: 3 };
    });
    expect(await h.controller.accept()).toBe(true);
  });

  it("does not issue a native token for a preview advertised while an explicit apply is pending", async () => {
    const h = setup();
    const pending = deferred<false | { version: number }>();
    vi.mocked(h.host.accept).mockReturnValueOnce(pending.promise);
    h.controller.observePreview(edit, h.get());
    const accepting = h.controller.accept();
    const token = h.controller.observePreview(edit, h.get());
    expect(token).toBeUndefined();
    pending.resolve(false);
    expect(await accepting).toBe(false);
  });

  it("issues a native token to a queued preview published synchronously after acceptance", async () => {
    const h = setup();
    const after = { ...h.get(), version: 2, text: edit.text };
    const next = { start: edit.text.length, end: edit.text.length, text: ";" };
    let token: ReturnType<typeof h.controller.observePreview>;
    vi.mocked(h.host.publishQueued).mockImplementationOnce((candidate) => {
      token = h.controller.observePreview(candidate.edit, candidate.snapshot, () => true);
      return true;
    });
    h.controller.observePreview(edit, h.get());
    h.controller.enqueue(next, after);
    expect(await h.controller.accept()).toBe(true);
    expect(token).toBeDefined();
    const final = {
      ...after,
      version: 3,
      text: `${edit.text};`,
      cursor: edit.text.length + 1,
      selection: { start: edit.text.length + 1, end: edit.text.length + 1 },
    };
    h.set(final);
    expect(
      h.controller.acknowledgeNative(token!, { before: after, after: final, edit: next }),
    ).toBe(true);
    expect(h.host.outcome).toHaveBeenCalledTimes(2);
  });

  it("records the complete applied replacement and advances only an exact queued snapshot", async () => {
    const h = setup();
    const predicted = { ...h.get(), version: 2, text: edit.text };
    const next = { start: edit.text.length, end: edit.text.length, text: ";" };
    h.controller.observePreview(edit, h.get());
    h.controller.enqueue(next, { ...predicted, cursor: 0 });
    h.controller.enqueue(next, predicted);
    expect(await h.controller.accept()).toBe(true);
    expect(h.host.outcome).toHaveBeenCalledWith({
      kind: "accepted",
      record: {
        fileId: "file:///a.ts",
        beforeText: "call()",
        afterText: edit.text,
        kind: "assistant",
        changes: [{ offset: 0, removedText: "call()", insertedText: edit.text }],
      },
    });
    expect(h.host.publishQueued).toHaveBeenCalledOnce();
    expect(h.host.publishQueued).toHaveBeenCalledWith({ edit: next, snapshot: predicted });
    expect(h.host.accept).toHaveBeenCalledOnce();
  });

  it("skips a rejected queued candidate and does not request work when the queue is exhausted", async () => {
    const h = setup();
    const predicted = { ...h.get(), version: 2, text: edit.text };
    const next = { start: 0, end: 0, text: "x" };
    vi.mocked(h.host.publishQueued).mockReturnValueOnce(false).mockReturnValueOnce(true);
    h.controller.observePreview(edit, h.get());
    h.controller.enqueue(next, predicted);
    h.controller.enqueue({ ...next, text: "y" }, predicted);
    expect(await h.controller.accept()).toBe(true);
    expect(h.host.publishQueued).toHaveBeenCalledTimes(2);
    expect(h.host.invalidate).not.toHaveBeenCalled();
    expect(h.host.cancelSpeculative).not.toHaveBeenCalled();
  });

  it("skips a queued automatic rewrite of accepted text and advances an unrelated candidate", async () => {
    const h = setup();
    const predicted = { ...h.get(), version: 2, text: edit.text };
    const rewrite = { start: 0, end: 4, text: "replace" };
    const unrelated = { start: edit.text.length, end: edit.text.length, text: ";" };
    h.controller.observePreview(edit, h.get());
    h.controller.enqueue(rewrite, predicted);
    h.controller.enqueue(unrelated, predicted);
    expect(await h.controller.accept()).toBe(true);
    expect(h.host.publishQueued).toHaveBeenCalledOnce();
    expect(h.host.publishQueued).toHaveBeenCalledWith({ edit: unrelated, snapshot: predicted });
  });

  it("dismisses current preview and clears queued and speculative work", async () => {
    const h = setup();
    h.controller.observePreview(edit, h.get());
    h.controller.enqueue({ start: 0, end: 0, text: "x" }, h.get());
    expect(h.controller.dismiss()).toBe(true);
    expect(h.host.invalidate).toHaveBeenCalledOnce();
    expect(h.host.cancelSpeculative).toHaveBeenCalledOnce();
    expect(h.host.outcome).toHaveBeenCalledWith({ kind: "dismissed" });
    expect(h.controller.dismiss()).toBe(false);
    expect(await h.controller.accept()).toBe(false);
    expect(h.host.publishQueued).not.toHaveBeenCalled();
  });

  it("rejects stale previews and malformed or no-op queued edits", async () => {
    const h = setup();
    for (const bad of [
      { ...edit, start: -1 },
      { ...edit, start: 2, end: 1 },
      { ...edit, end: 7 },
      { ...edit, start: 0.5 },
      { ...edit, text: 1 },
      { ...edit, text: "call()" },
    ]) {
      expect(h.controller.enqueue(bad as typeof edit, h.get())).toBe(false);
      h.controller.observePreview(bad as typeof edit, h.get());
      expect(await h.controller.accept()).toBe(false);
    }
    h.controller.observePreview(edit, h.get());
    h.set({ ...h.get(), version: 2 });
    expect(await h.controller.accept()).toBe(false);
    expect(h.host.accept).not.toHaveBeenCalled();
    expect(h.controller.dismiss()).toBe(false);
  });

  it("blocks automatic rewrites of accepted text only while the document is unchanged", async () => {
    const h = setup();
    h.controller.observePreview(edit, h.get());
    await h.controller.accept();
    const current = h.get();
    expect(h.controller.allowsAutomatic({ start: 0, end: 4, text: "other" }, current)).toBe(false);
    expect(h.controller.allowsAutomatic({ start: 4, end: 4, text: "x" }, current)).toBe(false);
    expect(
      h.controller.allowsAutomatic(
        { start: edit.text.length, end: edit.text.length, text: ";" },
        current,
      ),
    ).toBe(true);
    expect(
      h.controller.allowsAutomatic({ start: 0, end: 4, text: "other" }, { ...current, version: 3 }),
    ).toBe(true);
    expect(
      h.controller.allowsAutomatic(
        { start: 0, end: 4, text: "other" },
        { ...current, uri: "file:///b.ts" },
      ),
    ).toBe(true);
    expect(h.controller.allowsAutomatic({ start: -1, end: 0, text: "x" }, current)).toBe(false);
  });

  it("does not emit acceptance for failed or thrown applications", async () => {
    for (const result of [false as const, new Error("failed")]) {
      const h = setup();
      vi.mocked(h.host.accept).mockImplementationOnce(() => {
        if (result instanceof Error) throw result;
        return result;
      });
      h.controller.observePreview(edit, h.get());
      expect(await h.controller.accept()).toBe(false);
      expect(h.host.outcome).not.toHaveBeenCalled();
    }
  });

  it("records a successful application even when the active editor changes before completion", async () => {
    const h = setup();
    const pending = deferred<false | { version: number }>();
    vi.mocked(h.host.accept).mockReturnValueOnce(pending.promise);
    h.controller.observePreview(edit, h.get());
    h.controller.enqueue(
      { start: 0, end: 0, text: "x" },
      { ...h.get(), version: 2, text: edit.text },
    );
    const accepting = h.controller.accept();
    h.set({ ...h.get(), editor: 2, uri: "file:///b.ts" });
    pending.resolve({ version: 2 });
    expect(await accepting).toBe(true);
    expect(h.host.outcome).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "accepted",
        record: expect.objectContaining({ beforeText: "call()", afterText: edit.text }),
      }),
    );
    expect(h.host.publishQueued).not.toHaveBeenCalled();
    const returned = { ...initial(), version: 2, text: edit.text };
    expect(h.controller.allowsAutomatic({ start: 0, end: 4, text: "other" }, returned)).toBe(false);
  });

  it("prevents concurrent acceptance and does not publish queued work after invalidation", async () => {
    const h = setup();
    const pending = deferred<false | { version: number }>();
    vi.mocked(h.host.accept).mockReturnValueOnce(pending.promise);
    h.controller.observePreview(edit, h.get());
    h.controller.enqueue(
      { start: 0, end: 0, text: "x" },
      { ...h.get(), version: 2, text: edit.text },
    );
    const accepting = h.controller.accept();
    expect(await h.controller.accept()).toBe(false);
    h.controller.invalidate();
    h.set({ ...h.get(), version: 2, text: edit.text });
    pending.resolve({ version: 2 });
    expect(await accepting).toBe(true);
    expect(h.host.publishQueued).not.toHaveBeenCalled();
  });

  it("preserves a newer preview and queue when an invalidated acceptance settles", async () => {
    const h = setup();
    const pending = deferred<false | { version: number }>();
    vi.mocked(h.host.accept).mockReturnValueOnce(pending.promise);
    h.controller.observePreview(edit, h.get());
    const first = h.controller.accept();
    h.controller.invalidate();
    h.controller.observePreview(edit, h.get());
    const predicted = { ...h.get(), version: 2, text: edit.text };
    const next = { start: edit.text.length, end: edit.text.length, text: ";" };
    h.controller.enqueue(next, predicted);
    pending.resolve(false);
    expect(await first).toBe(false);
    expect(await h.controller.accept()).toBe(true);
    expect(h.host.publishQueued).toHaveBeenCalledWith({ edit: next, snapshot: predicted });
  });

  it.each(["success in another document", "rejection"] as const)(
    "preserves newer queued work after an invalidated %s",
    async (result) => {
      const h = setup();
      let resolve!: (value: false | { version: number }) => void;
      let reject!: (reason: Error) => void;
      const pending = new Promise<false | { version: number }>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      vi.mocked(h.host.accept).mockReturnValueOnce(pending);
      h.controller.observePreview(edit, h.get());
      const first = h.controller.accept();
      h.controller.invalidate();
      h.controller.observePreview(edit, h.get());
      const predicted = { ...h.get(), version: 2, text: edit.text };
      const next = { start: edit.text.length, end: edit.text.length, text: ";" };
      h.controller.enqueue(next, predicted);
      if (result === "success in another document") {
        h.set({ ...h.get(), uri: "file:///b.ts" });
        resolve({ version: 2 });
        expect(await first).toBe(true);
        h.set(initial());
      } else {
        reject(new Error("failed"));
        expect(await first).toBe(false);
      }
      expect(await h.controller.accept()).toBe(true);
      expect(h.host.publishQueued).toHaveBeenCalledWith({ edit: next, snapshot: predicted });
    },
  );

  it("preserves newer queued work if publication invalidates and then throws", async () => {
    const h = setup();
    const predicted = { ...h.get(), version: 2, text: edit.text };
    const firstNext = { start: edit.text.length, end: edit.text.length, text: ";" };
    const newEdit = { start: edit.text.length, end: edit.text.length, text: "!" };
    const newPredicted = { ...predicted, version: 3, text: `${edit.text}!` };
    const newNext = { start: newPredicted.text.length, end: newPredicted.text.length, text: ";" };
    vi.mocked(h.host.publishQueued).mockImplementationOnce(() => {
      h.controller.invalidate();
      h.controller.observePreview(newEdit, h.get());
      h.controller.enqueue(newNext, newPredicted);
      throw new Error("publication failed");
    });
    vi.mocked(h.host.accept)
      .mockImplementationOnce(() => {
        h.set(predicted);
        return { version: 2 };
      })
      .mockImplementationOnce(() => {
        h.set(newPredicted);
        return { version: 3 };
      });
    h.controller.observePreview(edit, h.get());
    h.controller.enqueue(firstNext, predicted);
    expect(await h.controller.accept()).toBe(true);
    expect(await h.controller.accept()).toBe(true);
    expect(h.host.publishQueued).toHaveBeenLastCalledWith({
      edit: newNext,
      snapshot: newPredicted,
    });
  });

  it("guards accepted text in another editor showing the same unchanged document", async () => {
    const h = setup();
    h.controller.observePreview(edit, h.get());
    expect(await h.controller.accept()).toBe(true);
    const split = { ...h.get(), editor: 2 };
    expect(h.controller.allowsAutomatic({ start: 0, end: 4, text: "other" }, split)).toBe(false);
  });

  it("disposes idempotently and refuses later work", async () => {
    const h = setup();
    h.controller.dispose();
    h.controller.dispose();
    h.controller.observePreview(edit, h.get());
    expect(h.controller.enqueue(edit, h.get())).toBe(false);
    expect(await h.controller.accept()).toBe(false);
    expect(h.controller.dismiss()).toBe(false);
    expect(h.host.invalidate).toHaveBeenCalledOnce();
    expect(h.host.cancelSpeculative).toHaveBeenCalledOnce();
  });

  it("guards an accepted deletion at its original position", async () => {
    const h = setup();
    const deletion = { start: 1, end: 3, text: "" };
    vi.mocked(h.host.accept).mockImplementationOnce(() => {
      h.set({ ...h.get(), version: 2, text: "cl()" });
      return { version: 2 };
    });
    h.controller.observePreview(deletion, h.get());
    expect(await h.controller.accept()).toBe(true);
    expect(h.controller.allowsAutomatic({ start: 1, end: 1, text: "a" }, h.get())).toBe(false);
    expect(h.controller.allowsAutomatic({ start: 2, end: 2, text: "a" }, h.get())).toBe(true);
  });

  it("captures previews and queued candidates independently of later mutations", async () => {
    const h = setup();
    const candidate = { ...edit };
    const snapshot = { ...h.get() };
    const predicted = { ...snapshot, version: 2, text: edit.text };
    const next = { start: 0, end: 0, text: "x" };
    h.controller.observePreview(candidate, snapshot);
    h.controller.enqueue(next, predicted);
    candidate.text = "mutated";
    snapshot.text = "mutated";
    next.text = "mutated";
    predicted.text = "mutated";
    expect(await h.controller.accept()).toBe(true);
    expect(h.host.publishQueued).toHaveBeenCalledWith(
      expect.objectContaining({ edit: expect.objectContaining({ text: "x" }) }),
    );
    expect(h.host.outcome).toHaveBeenCalledWith(
      expect.objectContaining({ record: expect.objectContaining({ afterText: edit.text }) }),
    );
  });

  it("preserves successful acceptance when observers or queued publication throw", async () => {
    for (const failure of ["outcome", "publishQueued"] as const) {
      const h = setup();
      vi.mocked(h.host[failure]).mockImplementationOnce(() => {
        throw new Error("observer failed");
      });
      h.controller.observePreview(edit, h.get());
      h.controller.enqueue(
        { start: 0, end: 0, text: "x" },
        { ...h.get(), version: 2, text: edit.text },
      );
      expect(await h.controller.accept()).toBe(true);
    }
  });

  it("integrates with the foreground coordinator and applies a multiline edit atomically", async () => {
    let snapshot = initial();
    let controller: ReturnType<typeof createAcceptanceController>;
    const inference = vi.fn(async () => edit);
    const apply = vi.fn((candidate: typeof edit) => {
      snapshot = {
        ...snapshot,
        version: snapshot.version + 1,
        text:
          snapshot.text.slice(0, candidate.start) +
          candidate.text +
          snapshot.text.slice(candidate.end),
        cursor: candidate.start + candidate.text.length,
        selection: {
          start: candidate.start + candidate.text.length,
          end: candidate.start + candidate.text.length,
        },
      };
      return true;
    });
    const foreground = createForegroundCoordinator({
      snapshot: () => snapshot,
      context: async () => "context",
      history: async () => "history",
      intent: async () => "intent",
      request: inference,
      present: (candidate, captured) => controller.observePreview(candidate, captured),
      clear: vi.fn(),
      apply,
      reveal: vi.fn(),
    });
    const outcome = vi.fn();
    controller = createAcceptanceController({
      snapshot: () => snapshot,
      accept: async () => ((await foreground.accept()) ? { version: snapshot.version } : false),
      invalidate: foreground.invalidate,
      cancelSpeculative: vi.fn(),
      publishQueued: ({ snapshot: captured, edit: candidate }) =>
        foreground.publish(captured, candidate),
      outcome,
    });
    await foreground.trigger("manual");
    const predicted = {
      ...snapshot,
      version: 2,
      text: edit.text,
      cursor: edit.text.length,
      selection: { start: edit.text.length, end: edit.text.length },
    };
    controller.enqueue({ start: edit.text.length, end: edit.text.length, text: ";" }, predicted);
    expect(await controller.accept()).toBe(true);
    expect(apply).toHaveBeenCalledOnce();
    expect(snapshot.text).toBe(edit.text);
    expect(snapshot.cursor).toBe(edit.text.length);
    expect(await controller.accept()).toBe(true);
    expect(snapshot.text).toBe(`${edit.text};`);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(inference).toHaveBeenCalledOnce();
    expect(outcome).toHaveBeenCalledTimes(2);
  });
});

describe("acceptance keybindings", () => {
  it("limits shortcuts to the appropriate editor and widget contexts", () => {
    const bindings = ACCEPTANCE_CONTRIBUTIONS.keybindings;
    const matches = (key: string, context: Record<string, boolean>) =>
      bindings.some(
        (binding) =>
          binding.key === key &&
          binding.when
            .split(" && ")
            .every((term) => (term.startsWith("!") ? !context[term.slice(1)] : !!context[term])),
      );
    const eligible = {
      editorTextFocus: true,
      "openaiNextEdit.suggestionVisible": true,
      editorHasSelection: false,
      inSnippetMode: false,
      suggestWidgetVisible: false,
      isLinux: true,
    };
    expect(matches("tab", eligible)).toBe(true);
    expect(matches("escape", eligible)).toBe(true);
    expect(matches("alt+tab", eligible)).toBe(false);
    const widget = { ...eligible, suggestWidgetVisible: true };
    expect(matches("tab", widget)).toBe(false);
    expect(matches("escape", widget)).toBe(false);
    expect(matches("alt+tab", widget)).toBe(true);
    expect(matches("alt+l", widget)).toBe(true);
    expect(matches("alt+l", { ...widget, isLinux: false })).toBe(false);
    for (const changed of [
      { editorTextFocus: false },
      { "openaiNextEdit.suggestionVisible": false },
      { editorHasSelection: true },
      { inSnippetMode: true },
    ]) {
      expect(matches("tab", { ...eligible, ...changed })).toBe(false);
      expect(matches("alt+tab", { ...widget, ...changed })).toBe(false);
    }
    expect(bindings.find((binding) => binding.key === "escape")?.command).toBe(
      ACCEPTANCE_COMMANDS.dismiss,
    );
    expect(bindings.find((binding) => binding.key === "alt+tab")?.command).toBe(
      ACCEPTANCE_COMMANDS.accept,
    );
  });
});
