import { isSameForegroundSnapshot } from "../lifecycle";
import type { ForegroundEdit, ForegroundSnapshot } from "../lifecycle";

export interface AnticipationHost<Request> {
  snapshot(): ForegroundSnapshot | undefined;
  foregroundBusy(): boolean;
  /** Include all automatic-request policy, including the post-acceptance guard. */
  eligible(snapshot: ForegroundSnapshot): boolean;
  prepare(
    target: ForegroundSnapshot,
    signal: AbortSignal,
  ): Promise<{ key: string; request: Request } | undefined>;
  request(
    request: Request,
    target: ForegroundSnapshot,
    signal: AbortSignal,
  ): Promise<ForegroundEdit | undefined>;
  now?(): number;
}

function eligible(s: ForegroundSnapshot | undefined): s is ForegroundSnapshot {
  if (!s) return false;
  const blockers = [
    s.snoozed,
    s.excluded,
    s.readOnly,
    s.multilineSelection,
    s.snippetActive,
    s.tooLarge,
    s.recentBulkEdit,
  ];
  return (
    s.enabled &&
    s.focused &&
    s.supported &&
    !blockers.some(Boolean) &&
    Number.isSafeInteger(s.version) &&
    Number.isSafeInteger(s.cursor) &&
    s.cursor >= 0 &&
    s.cursor <= s.text.length &&
    s.selection.start === s.cursor &&
    s.selection.end === s.cursor
  );
}

function capture(snapshot: ForegroundSnapshot): ForegroundSnapshot {
  return Object.freeze({ ...snapshot, selection: Object.freeze({ ...snapshot.selection }) });
}

function isSameEligibleSnapshot(a: ForegroundSnapshot, b: ForegroundSnapshot | undefined): boolean {
  return eligible(b) && isSameForegroundSnapshot(a, b);
}

/** One nearby prediction, one request, and a short lifetime per speculation. */
export function createAnticipationCoordinator<Request>(host: AnticipationHost<Request>) {
  let disposed = false;
  let entry:
    | {
        base: ForegroundSnapshot;
        target: ForegroundSnapshot;
        controller: AbortController;
        expires: number;
        key?: string;
        edit?: ForegroundEdit;
      }
    | undefined;
  const counts = { hits: 0, misses: 0, extraRequests: 0, remainingWaitMs: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const now = () => host.now?.() ?? performance.now();
  function invalidate() {
    const old = entry;
    entry = undefined;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    old?.controller.abort();
  }

  function current(value: NonNullable<typeof entry>, allowForeground = false): boolean {
    const snapshot = host.snapshot();
    const live = snapshot && capture(snapshot);
    return (
      !disposed &&
      entry === value &&
      !value.controller.signal.aborted &&
      now() < value.expires &&
      (allowForeground || !host.foregroundBusy()) &&
      eligible(live) &&
      host.eligible(live) &&
      host.eligible(value.target) &&
      (isSameEligibleSnapshot(value.base, live) || isSameEligibleSnapshot(value.target, live)) &&
      isSameEligibleSnapshot(live, host.snapshot()) &&
      entry === value &&
      !disposed &&
      !value.controller.signal.aborted
    );
  }

  function update() {
    if (entry && !current(entry, !!entry.edit)) invalidate();
  }

  function foregroundStarted() {
    if (entry && !entry.edit) invalidate();
  }

  function selectionMatch(actual: ForegroundSnapshot): "base" | "pending" | "ready" | undefined {
    const value = entry;
    if (!value || now() >= value.expires) return undefined;
    // A delayed editor notification can still report the post-acceptance cursor.
    if (isSameEligibleSnapshot(value.base, actual)) return "base";
    if (isSameEligibleSnapshot(value.target, actual)) return value.edit ? "ready" : "pending";
    return undefined;
  }

  async function speculate(): Promise<void> {
    invalidate();
    const snapshot = host.snapshot();
    const base = snapshot && capture(snapshot);
    if (disposed || host.foregroundBusy() || !eligible(base) || !host.eligible(base)) return;
    const newline = base.text.indexOf("\n", base.cursor);
    if (newline < 0 || newline + 1 >= base.text.length) return;
    const target = capture({
      ...base,
      cursor: newline + 1,
      selection: { start: newline + 1, end: newline + 1 },
    });
    if (!host.eligible(target)) return;
    const value = {
      base,
      target,
      controller: new AbortController(),
      expires: now() + 5000,
    };
    entry = value;
    timer = setTimeout(() => invalidate(), 5000);
    try {
      if (!current(value)) return;
      const prepared = await host.prepare(target, value.controller.signal);
      if (!current(value) || !prepared) return;
      counts.extraRequests++;
      const edit = await host.request(prepared.request, target, value.controller.signal);
      if (!edit) return;
      const { start, end, text, postApplyCursor } = edit;
      if (
        !current(value) ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start > end ||
        end > target.text.length ||
        typeof text !== "string"
      )
        return;
      entry = {
        ...value,
        key: prepared.key,
        edit: Object.freeze({
          start,
          end,
          text,
          ...(postApplyCursor === undefined ? {} : { postApplyCursor }),
        }),
      };
    } catch {
      // Failed speculative work is never surfaced.
    } finally {
      if (entry === value) invalidate();
    }
  }

  function take(actual: ForegroundSnapshot, key: string): ForegroundEdit | undefined {
    const value = entry;
    actual = capture(actual);
    // A foreground request always preempts pending speculative work.
    const hit =
      value &&
      current(value, true) &&
      isSameEligibleSnapshot(value.target, actual) &&
      isSameEligibleSnapshot(actual, host.snapshot()) &&
      value.key === key &&
      entry === value &&
      !disposed &&
      !value.controller.signal.aborted &&
      value.edit;
    invalidate();
    if (hit) {
      counts.hits++;
      return hit;
    }
    counts.misses++;
    return undefined;
  }

  function recordForegroundWait(milliseconds: number) {
    if (Number.isFinite(milliseconds) && milliseconds >= 0) counts.remainingWaitMs += milliseconds;
  }

  function metrics() {
    return { ...counts };
  }

  function dispose() {
    disposed = true;
    invalidate();
  }
  return {
    speculate,
    selectionMatch,
    take,
    update,
    foregroundStarted,
    invalidate,
    dispose,
    metrics,
    recordForegroundWait,
  };
}
