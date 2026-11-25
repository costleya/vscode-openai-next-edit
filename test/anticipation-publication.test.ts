import { describe, expect, it, vi } from "vite-plus/test";
import { createAcceptanceController } from "../src/acceptance";
import {
  createForegroundCoordinator,
  type ForegroundEdit,
  type ForegroundSnapshot,
} from "../src/lifecycle";
import { createAnticipationCoordinator } from "../src/anticipation";

function harness() {
  let live: ForegroundSnapshot = {
    uri: "file:///example.ts",
    editor: 1,
    version: 1,
    text: "a\nold",
    languageId: "typescript",
    cursor: 0,
    selection: { start: 0, end: 0 },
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
  let speculativeEdit: ForegroundEdit = { start: 2, end: 5, text: "new" };
  const presented = vi.fn();
  const foregroundRequest = vi.fn(async () => undefined);
  const foreground = createForegroundCoordinator({
    snapshot: () => live,
    context: async () => ({}),
    history: async () => ({}),
    intent: async () => ({}),
    request: foregroundRequest,
    present: (edit, snapshot) => {
      presented(edit, snapshot);
      acceptance.observePreview(edit, snapshot);
    },
    clear: () => {},
    apply: (edit, snapshot) => {
      const cursor = edit.postApplyCursor ?? edit.start + edit.text.length;
      live = {
        ...snapshot,
        text: snapshot.text.slice(0, edit.start) + edit.text + snapshot.text.slice(edit.end),
        version: snapshot.version + 1,
        cursor,
        selection: { start: cursor, end: cursor },
      };
      return true;
    },
    reveal: () => {},
  });
  const acceptance = createAcceptanceController({
    snapshot: () => live,
    accept: async () => ((await foreground.accept()) ? { version: live.version } : false),
    invalidate: () => foreground.invalidate(),
    cancelSpeculative: () => {},
    publishQueued: ({ snapshot, edit }) => foreground.publish(snapshot, edit),
    outcome: () => {},
  });
  const anticipation = createAnticipationCoordinator({
    snapshot: () => live,
    enabled: () => true,
    foregroundBusy: () => false,
    eligible: () => true,
    prepare: async () => ({ key: "key", request: "request" }),
    request: async () => speculativeEdit,
  });
  function moveToTarget() {
    live = { ...live, cursor: 2, selection: { start: 2, end: 2 } };
  }
  function dispose() {
    anticipation.dispose();
    acceptance.dispose();
    foreground.dispose();
  }
  return {
    get live() {
      return live;
    },
    set live(value: ForegroundSnapshot) {
      live = value;
    },
    set speculativeEdit(value: ForegroundEdit) {
      speculativeEdit = value;
    },
    foreground,
    acceptance,
    anticipation,
    foregroundRequest,
    presented,
    moveToTarget,
    dispose,
  };
}

describe("anticipated publication", () => {
  it("publishes a valid cached hit without foreground inference", async () => {
    const h = harness();
    await h.anticipation.speculate();
    h.moveToTarget();
    const snapshot = h.live;
    const edit = h.anticipation.take(snapshot, "key");
    expect(edit).toEqual({ start: 2, end: 5, text: "new" });
    expect(h.foreground.publish(snapshot, edit!)).toBe(true);
    expect(h.presented).toHaveBeenCalledOnce();
    expect(h.presented).toHaveBeenCalledWith(edit, snapshot);
    expect(h.foregroundRequest).not.toHaveBeenCalled();
    h.dispose();
  });

  it("rejects a taken hit when the live document changes before publication", async () => {
    const h = harness();
    await h.anticipation.speculate();
    h.moveToTarget();
    const snapshot = h.live;
    const edit = h.anticipation.take(snapshot, "key");
    expect(edit).toBeDefined();
    h.live = { ...snapshot, version: snapshot.version + 1, text: "a\nchanged" };
    expect(h.foreground.publish(snapshot, edit!)).toBe(false);
    expect(h.presented).not.toHaveBeenCalled();
    expect(h.foregroundRequest).not.toHaveBeenCalled();
    h.dispose();
  });

  it("preserves an explicit cursor at the document start when accepting a cached replacement there", async () => {
    const h = harness();
    class SpeculativeEdit {
      readonly start = 0;
      readonly end = 1;
      readonly text = "A";

      get postApplyCursor() {
        return 0;
      }
    }
    h.speculativeEdit = new SpeculativeEdit();
    await h.anticipation.speculate();
    h.moveToTarget();
    const snapshot = h.live;
    const edit = h.anticipation.take(snapshot, "key");
    expect(edit).toEqual({ start: 0, end: 1, text: "A", postApplyCursor: 0 });
    expect(h.foreground.publish(snapshot, edit!)).toBe(true);
    expect(h.presented).toHaveBeenCalledWith(edit, snapshot);
    expect(await h.acceptance.accept()).toBe(true);
    expect(h.live).toMatchObject({ text: "A\nold", cursor: 0, selection: { start: 0, end: 0 } });
    expect(h.foregroundRequest).not.toHaveBeenCalled();
    h.dispose();
  });

  it("preserves an invalid cursor so publication rejects the cached edit", async () => {
    const h = harness();
    h.speculativeEdit = { start: 2, end: 5, text: "new", postApplyCursor: 6 };
    await h.anticipation.speculate();
    h.moveToTarget();
    const snapshot = h.live;
    const edit = h.anticipation.take(snapshot, "key");
    expect(edit).toEqual({ start: 2, end: 5, text: "new", postApplyCursor: 6 });
    expect(h.foreground.publish(snapshot, edit!)).toBe(false);
    expect(h.presented).not.toHaveBeenCalled();
    expect(h.foregroundRequest).not.toHaveBeenCalled();
    h.dispose();
  });

  it("guards a cached rewrite of an accepted edit at the resulting revision", async () => {
    const h = harness();
    expect(h.foreground.publish(h.live, { start: 2, end: 5, text: "new" })).toBe(true);
    expect(await h.acceptance.accept()).toBe(true);
    expect(h.live.text).toBe("a\nnew");
    expect(h.live.version).toBe(2);
    h.live = { ...h.live, cursor: 0, selection: { start: 0, end: 0 } };
    h.speculativeEdit = { start: 2, end: 5, text: "rewrite" };
    await h.anticipation.speculate();
    h.moveToTarget();
    const snapshot = h.live;
    const edit = h.anticipation.take(snapshot, "key");
    expect(edit).toEqual({ start: 2, end: 5, text: "rewrite" });
    const publish = vi.spyOn(h.foreground, "publish");
    if (edit && h.acceptance.allowsAutomatic(edit, snapshot)) h.foreground.publish(snapshot, edit);
    expect(h.acceptance.allowsAutomatic(edit!, snapshot)).toBe(false);
    expect(publish).not.toHaveBeenCalled();
    expect(h.presented).toHaveBeenCalledOnce();
    expect(h.foregroundRequest).not.toHaveBeenCalled();
    h.dispose();
  });
});
