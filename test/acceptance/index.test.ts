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
    let queuedEdit: typeof edit | undefined;
    let queuedWork: Promise<void> | undefined;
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
      request: async () => {
        if (queuedEdit) {
          const candidate = queuedEdit;
          queuedEdit = undefined;
          return candidate;
        }
        return inference();
      },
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
      publishQueued: (suggestion) => {
        queuedEdit = suggestion.edit;
        queuedWork = foreground.trigger("automatic");
        return true;
      },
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
    await queuedWork;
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
