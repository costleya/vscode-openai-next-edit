import type { TextRange } from "../context/index";

/** All offsets are UTF-16 offsets into text. Revision identities must change whenever
 * the corresponding configuration or credential changes, including removal. */
export interface ForegroundSnapshot {
  readonly uri: string;
  readonly editor: string | number;
  readonly version: number;
  readonly text: string;
  readonly languageId: string;
  readonly cursor: number;
  readonly selection: Readonly<TextRange>;
  /** Host revision that changes whenever request configuration changes. */
  readonly configurationRevision: string | number;
  /** Host revision that changes when credentials change or are removed. Never a secret. */
  readonly credentialRevision: string | number;
  readonly enabled: boolean;
  readonly focused: boolean;
  readonly snoozed: boolean;
  readonly excluded: boolean;
  readonly readOnly: boolean;
  readonly supported: boolean;
  readonly multilineSelection: boolean;
  readonly snippetActive: boolean;
  readonly tooLarge: boolean;
  readonly recentBulkEdit: boolean;
}

export interface ForegroundEdit extends Readonly<TextRange> {
  readonly text: string;
}
export type TriggerKind = "automatic" | "manual";
export interface ForegroundHost<Context, History, Intent> {
  /** Returns the current active editor, or undefined when no editor is active. */
  snapshot(): ForegroundSnapshot | undefined;
  context(snapshot: ForegroundSnapshot, signal: AbortSignal): Promise<Context | undefined>;
  history(snapshot: ForegroundSnapshot, signal: AbortSignal): Promise<History>;
  intent(
    context: Context,
    history: History,
    snapshot: ForegroundSnapshot,
    kind: TriggerKind,
    signal: AbortSignal,
  ): Promise<Intent | undefined>;
  request(
    intent: Intent,
    snapshot: ForegroundSnapshot,
    signal: AbortSignal,
  ): Promise<ForegroundEdit | undefined>;
  /** apply must synchronously enqueue a version-bound operation that rejects a changed document. */
  present(edit: ForegroundEdit, snapshot: ForegroundSnapshot): void;
  clear(): void;
  apply(edit: ForegroundEdit, snapshot: ForegroundSnapshot): boolean | PromiseLike<boolean>;
  reveal(offset: number): void;
  /** Off by default; true uses 1500 ms. */
  contextExitDelay?: "off" | true | number;
}

function capture(snapshot: ForegroundSnapshot | undefined): ForegroundSnapshot | undefined {
  return (
    snapshot &&
    Object.freeze({
      ...snapshot,
      selection: Object.freeze({ ...snapshot.selection }),
    })
  );
}

function eligible(s: ForegroundSnapshot | undefined): s is ForegroundSnapshot {
  return (
    !!s &&
    s.enabled &&
    s.focused &&
    !s.snoozed &&
    !s.excluded &&
    !s.readOnly &&
    s.supported &&
    !s.multilineSelection &&
    !s.snippetActive &&
    !s.tooLarge &&
    !s.recentBulkEdit &&
    Number.isSafeInteger(s.version) &&
    Number.isSafeInteger(s.cursor) &&
    Number.isSafeInteger(s.selection.start) &&
    Number.isSafeInteger(s.selection.end) &&
    s.cursor >= 0 &&
    s.cursor <= s.text.length &&
    s.selection.start >= 0 &&
    s.selection.start <= s.selection.end &&
    s.selection.end <= s.text.length
  );
}
/** Compare snapshot values independently of each caller's eligibility policy. */
export function isSameForegroundSnapshot(
  a: ForegroundSnapshot,
  b: ForegroundSnapshot | undefined,
): boolean {
  return (
    !!b &&
    a.selection.start === b.selection.start &&
    a.selection.end === b.selection.end &&
    (Object.keys(a) as (keyof ForegroundSnapshot)[]).every(
      (key) => key === "selection" || a[key] === b[key],
    )
  );
}

function isSameEligibleSnapshot(a: ForegroundSnapshot, b: ForegroundSnapshot | undefined): boolean {
  return eligible(b) && isSameForegroundSnapshot(a, b);
}

function validEdit(edit: ForegroundEdit, snapshot: ForegroundSnapshot): boolean {
  return (
    Number.isSafeInteger(edit.start) &&
    Number.isSafeInteger(edit.end) &&
    edit.start >= 0 &&
    edit.start <= edit.end &&
    edit.end <= snapshot.text.length &&
    typeof edit.text === "string"
  );
}

/** Coordinates foreground work. Hosts call invalidate on editor, eligibility, configuration,
 * credential, or lifecycle changes; snapshot checks also guard unreported changes. */
export function createForegroundCoordinator<Context, History, Intent>(
  host: ForegroundHost<Context, History, Intent>,
) {
  let disposed = false;
  let generation = 0;
  let active:
    | { snapshot: ForegroundSnapshot; controller: AbortController; promise: Promise<void> }
    | undefined;
  let preview: { snapshot: ForegroundSnapshot; edit: ForegroundEdit } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancelTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function invalidate() {
    generation++;
    cancelTimer();
    const previous = active;
    active = undefined;
    previous?.controller.abort();
    if (preview) {
      preview = undefined;
      host.clear();
    }
  }

  function current(snapshot: ForegroundSnapshot, controller: AbortController): boolean {
    return (
      !disposed &&
      !controller.signal.aborted &&
      active?.controller === controller &&
      isSameEligibleSnapshot(snapshot, host.snapshot())
    );
  }

  function trigger(kind: TriggerKind): Promise<void> {
    cancelTimer();
    const snapshot = capture(host.snapshot());
    if (disposed || !eligible(snapshot)) {
      invalidate();
      return Promise.resolve();
    }
    if (active && isSameEligibleSnapshot(active.snapshot, snapshot)) return active.promise;
    if (preview && isSameEligibleSnapshot(preview.snapshot, snapshot)) return Promise.resolve();
    invalidate();
    const controller = new AbortController();
    // Schedule work in a microtask so active is installed before even synchronous failures.
    const promise = Promise.resolve().then(async () => {
      try {
        if (!current(snapshot, controller)) return;
        const context = await host.context(snapshot, controller.signal);
        if (!current(snapshot, controller) || context === undefined) return;
        const history = await host.history(snapshot, controller.signal);
        if (!current(snapshot, controller)) return;
        const intent = await host.intent(context, history, snapshot, kind, controller.signal);
        if (!current(snapshot, controller) || intent === undefined) return;
        const result = await host.request(intent, snapshot, controller.signal);
        if (!current(snapshot, controller) || !result || !validEdit(result, snapshot)) return;
        const edit = Object.freeze({ start: result.start, end: result.end, text: result.text });
        preview = { snapshot, edit };
        host.present(edit, snapshot);
        if (!current(snapshot, controller)) {
          if (preview?.edit === edit) {
            preview = undefined;
            host.clear();
          }
        }
      } catch {
        if (preview?.snapshot === snapshot) {
          preview = undefined;
          host.clear();
        }
        // Failed or cancelled work must never surface a partial result.
      } finally {
        if (active?.controller === controller) active = undefined;
      }
    });
    active = { snapshot, controller, promise };
    return promise;
  }

  async function accept(): Promise<boolean> {
    const value = preview;
    if (!value || disposed || !isSameEligibleSnapshot(value.snapshot, host.snapshot())) {
      invalidate();
      return false;
    }
    preview = undefined;
    const beforeClear = generation;
    host.clear();
    // clear may synchronously change editor state or invalidate the coordinator.
    if (
      disposed ||
      generation !== beforeClear ||
      preview ||
      !isSameEligibleSnapshot(value.snapshot, host.snapshot())
    )
      return false;
    try {
      return await host.apply(value.edit, value.snapshot);
    } catch {
      return false;
    }
  }

  function navigate(offset?: number): boolean {
    const value = preview;
    if (!value || disposed) {
      invalidate();
      return false;
    }
    const target = offset ?? value.edit.start;
    const previousLineEnd =
      value.edit.start > 0 && value.snapshot.text[value.edit.start - 1] === "\n"
        ? value.edit.start - (value.snapshot.text[value.edit.start - 2] === "\r" ? 2 : 1)
        : -1;
    if (
      !Number.isSafeInteger(target) ||
      target < 0 ||
      target > value.snapshot.text.length ||
      !((target >= value.edit.start && target <= value.edit.end) || target === previousLineEnd)
    ) {
      invalidate();
      return false;
    }
    const expected = {
      ...value.snapshot,
      cursor: target,
      selection: { start: target, end: target },
    };
    const current = capture(host.snapshot());
    if (
      !isSameEligibleSnapshot(value.snapshot, current) &&
      !isSameEligibleSnapshot(expected, current)
    ) {
      invalidate();
      return false;
    }
    if (isSameEligibleSnapshot(value.snapshot, current)) host.reveal(target);
    const next = capture(host.snapshot());
    if (disposed || preview !== value || !isSameEligibleSnapshot(expected, next)) {
      invalidate();
      return false;
    }
    preview = { ...value, snapshot: next! };
    try {
      host.present(value.edit, next!);
    } catch {
      invalidate();
      return false;
    }
    if (disposed || !preview || !isSameEligibleSnapshot(next!, host.snapshot())) {
      invalidate();
      return false;
    }
    return true;
  }

  function contextExited() {
    cancelTimer();
    const setting = host.contextExitDelay;
    const delay = setting === true ? 1500 : setting;
    if (disposed || typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) return;
    const snapshot = capture(host.snapshot());
    if (!eligible(snapshot)) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed && isSameEligibleSnapshot(snapshot, host.snapshot())) void trigger("automatic");
    }, delay);
  }

  function dispose() {
    disposed = true;
    invalidate();
  }
  return { trigger, invalidate, accept, navigate, contextExited, dispose };
}
