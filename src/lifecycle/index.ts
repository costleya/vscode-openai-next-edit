import type { TextRange } from "../context/index";
import { deletedBeforeCursor, inFlightCompletionAfterChanges, insertedAtCursor } from "../reuse";
import { splitsTextPair } from "../text-boundary";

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
  /** UTF-16 offset in the resulting document; defaults to the end of inserted text. */
  readonly postApplyCursor?: number;
}
export type TriggerKind = "automatic" | "manual";
export interface ForegroundHost<Context, History, Intent> {
  /** Returns the current active editor without side effects, or undefined when none is active. */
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
  /** Validate a candidate before it is presented; origin remains the original request snapshot. */
  validate?(
    edit: ForegroundEdit,
    snapshot: ForegroundSnapshot,
    origin: ForegroundSnapshot,
    signal: AbortSignal,
  ): Promise<ForegroundEdit | undefined>;
  typing?: {
    allows(intent: Intent): boolean;
    current(original: ForegroundSnapshot): boolean;
    retry(): void;
    expired(): void;
    transfer(original: ForegroundSnapshot, next: ForegroundSnapshot): void;
  };
  /** apply must synchronously enqueue a version-bound operation that rejects a changed document. */
  present(edit: ForegroundEdit, snapshot: ForegroundSnapshot): void;
  clear(): void;
  apply(edit: ForegroundEdit, snapshot: ForegroundSnapshot): boolean | PromiseLike<boolean>;
  reveal(offset: number): void;
  /** Off by default; true uses 1500 ms. */
  contextExitDelay?: "off" | true | number;
  /** Hosts with their own request ownership can route the delayed retrigger through it. */
  contextExitTrigger?(): void;
}

interface TypingState {
  snapshot: ForegroundSnapshot;
  interimCursors: number[];
  ready: Promise<void>;
  resolve: () => void;
}

function settleTyping(state: TypingState): void {
  state.interimCursors.length = 0;
  state.resolve();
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
/** Read-only eligibility guard shared by dispatch and session observers. */
export { eligible as isForegroundEligible };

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

function normalizeEdit(
  edit: ForegroundEdit,
  snapshot: ForegroundSnapshot,
): ForegroundEdit | undefined {
  const { start, end, text } = edit;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start > end ||
    end > snapshot.text.length ||
    typeof text !== "string"
  )
    return undefined;
  const result = snapshot.text.slice(0, start) + text + snapshot.text.slice(end);
  const postApplyCursor =
    edit.postApplyCursor === undefined ? start + text.length : edit.postApplyCursor;
  if (
    !Number.isSafeInteger(postApplyCursor) ||
    postApplyCursor < 0 ||
    postApplyCursor > result.length ||
    splitsTextPair(result, postApplyCursor)
  )
    return undefined;
  return Object.freeze({
    start,
    end,
    text,
    ...(edit.postApplyCursor === undefined ? {} : { postApplyCursor }),
  });
}

/** Coordinates foreground work. Hosts call invalidate on editor, eligibility, configuration,
 * credential, or lifecycle changes; snapshot checks also guard unreported changes. */
export function createForegroundCoordinator<Context, History, Intent>(
  host: ForegroundHost<Context, History, Intent>,
) {
  let disposed = false;
  let generation = 0;
  let active:
    | {
        snapshot: ForegroundSnapshot;
        controller: AbortController;
        promise: Promise<void>;
        typing?: TypingState;
      }
    | undefined;
  let preview: { snapshot: ForegroundSnapshot; edit: ForegroundEdit } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancelTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function invalidateWork(): number {
    generation++;
    const invalidation = generation;
    cancelTimer();
    const previous = active;
    const oldPreview = preview;
    active = undefined;
    preview = undefined;
    try {
      previous?.typing?.resolve();
      if (oldPreview) host.clear();
    } finally {
      previous?.controller.abort();
    }
    return invalidation;
  }

  function invalidate(): void {
    invalidateWork();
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
    const invalidation = invalidateWork();
    if (
      generation !== invalidation ||
      disposed ||
      !isSameEligibleSnapshot(snapshot, host.snapshot())
    )
      return active?.promise ?? Promise.resolve();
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
        if (host.typing?.allows(intent) && active?.controller === controller) {
          active.typing = {
            snapshot,
            interimCursors: [],
            ready: Promise.resolve(),
            resolve: () => {},
          };
        }
        const result = await host.request(intent, snapshot, controller.signal);
        if (active?.controller !== controller || controller.signal.aborted) return;
        if (!result) {
          const typing = active.typing;
          if (
            typing &&
            typing.snapshot !== snapshot &&
            (await waitForTyping(typing, controller)) &&
            host.typing?.current(snapshot)
          )
            host.typing.retry();
          return;
        }
        const edit = normalizeEdit(result, snapshot);
        if (!edit) return;
        await validateAndPresent(snapshot, edit, controller);
      } catch {
        // Failed or cancelled work must never surface a partial result.
      } finally {
        if (active?.controller === controller) active = undefined;
      }
    });
    active = { snapshot, controller, promise };
    return promise;
  }
  /** Advance an in-flight continuation only for a verified local caret edit. */
  function typing(
    next: ForegroundSnapshot,
    changes: readonly ForegroundEdit[],
    live: ForegroundSnapshot,
  ): boolean {
    const state = active?.typing;
    if (!state) return false;
    if (
      insertedAtCursor(state.snapshot, next, changes) === undefined &&
      !deletedBeforeCursor(state.snapshot, next, changes)
    )
      return false;
    state.resolve();
    state.interimCursors.push(state.snapshot.cursor);
    state.snapshot = capture(next)!;
    state.ready = new Promise<void>((resolve) => {
      state.resolve = resolve;
    });
    if (isSameEligibleSnapshot(state.snapshot, live)) settleTyping(state);
    return true;
  }
  /** Classify selection notifications that follow verified document changes. */
  function typingSelection(live = host.snapshot()): "settled" | "interim" | undefined {
    return observeTypingSelection(live, true);
  }
  function observeTypingSelection(
    live: ForegroundSnapshot | undefined,
    requireChange: boolean,
  ): "settled" | "interim" | undefined {
    const request = active;
    const state = request?.typing;
    if (
      !state ||
      (requireChange && state.snapshot === request.snapshot) ||
      !eligible(live) ||
      live.selection.start !== live.cursor ||
      live.selection.end !== live.cursor
    )
      return undefined;
    const { snapshot } = state;
    const settled = isSameForegroundSnapshot(snapshot, live);
    const interimIndex = state.interimCursors.indexOf(live.cursor);
    if (
      !settled &&
      (interimIndex === -1 ||
        splitsTextPair(live.text, live.cursor) ||
        !isSameForegroundSnapshot(snapshot, {
          ...live,
          cursor: snapshot.cursor,
          selection: snapshot.selection,
        }))
    )
      return undefined;
    if (
      !host.typing?.current(request.snapshot) ||
      active !== request ||
      state.snapshot !== snapshot
    )
      return undefined;
    if (settled) {
      settleTyping(state);
      return "settled";
    }
    // Selection can lag several document changes. Once it advances to a verified
    // boundary, earlier notifications can no longer explain a move back.
    state.interimCursors.splice(0, interimIndex);
    return "interim";
  }
  function continuationCurrent(live: ForegroundSnapshot): boolean {
    return observeTypingSelection(live, false) !== undefined;
  }
  function present(
    snapshot: ForegroundSnapshot,
    edit: ForegroundEdit,
    current: () => boolean,
  ): boolean {
    const value = { snapshot, edit };
    preview = value;
    let shown = false;
    try {
      host.present(edit, snapshot);
      shown = true;
    } catch {
      // Clear any partially displayed preview below.
    }
    try {
      if (shown && preview === value && current()) return true;
    } catch {
      // A failed freshness check cannot leave the preview staged.
    }
    if (preview === value) {
      preview = undefined;
      try {
        host.clear();
      } catch {
        /* The host could not clear the presentation. */
      }
    }
    return false;
  }
  async function waitForTyping(typing: TypingState, controller: AbortController): Promise<boolean> {
    function atExpectedCaret(): boolean {
      const live = host.snapshot();
      return isSameEligibleSnapshot(typing.snapshot, live);
    }

    while (!atExpectedCaret()) {
      const ready = typing.ready;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        ready.then(() => true),
        new Promise<false>((resolve) => {
          timeout = setTimeout(() => resolve(false), 1500);
        }),
      ]);
      clearTimeout(timeout);
      if (controller.signal.aborted || active?.controller !== controller) return false;
      if (!settled && !atExpectedCaret()) {
        host.typing!.expired();
        return false;
      }
      if (settled && ready === typing.ready && !atExpectedCaret()) return false;
    }
    if (controller.signal.aborted || active?.controller !== controller) return false;
    settleTyping(typing);
    return true;
  }
  async function validateAndPresent(
    origin: ForegroundSnapshot,
    originalEdit: ForegroundEdit,
    controller: AbortController,
  ): Promise<boolean> {
    for (;;) {
      if (disposed || controller.signal.aborted || active?.controller !== controller) return false;

      const typing = active.typing;
      let snapshot = origin;
      let edit = originalEdit;
      if (typing && typing.snapshot !== origin) {
        if (!(await waitForTyping(typing, controller))) return false;
        if (!isSameEligibleSnapshot(typing.snapshot, host.snapshot())) continue;
        if (!host.typing?.current(origin)) return false;
        const reused = inFlightCompletionAfterChanges(originalEdit, origin, typing.snapshot);
        if (!reused) {
          host.typing.retry();
          return false;
        }
        if (reused.kind === "consumed") return false;
        snapshot = typing.snapshot;
        edit = reused.candidate.edit;
      } else if (!current(origin, controller)) {
        return false;
      }

      const validated = host.validate
        ? await host.validate(edit, snapshot, origin, controller.signal)
        : edit;
      if (disposed || controller.signal.aborted || active?.controller !== controller) return false;

      // Typing may advance while validation is pending. Rebase and validate the new edit
      // instead of presenting a candidate validated against an older document.
      const latestTyping = active.typing;
      const typingAdvanced = latestTyping && latestTyping.snapshot !== origin;
      if (typingAdvanced) {
        if (!isSameEligibleSnapshot(snapshot, latestTyping.snapshot)) continue;
        if (!isSameEligibleSnapshot(snapshot, host.snapshot())) continue;
        if (!host.typing?.current(origin)) return false;
      } else if (!current(origin, controller)) {
        return false;
      }

      if (!validated) {
        if (typingAdvanced) host.typing!.retry();
        return false;
      }
      const finalEdit = normalizeEdit(validated, snapshot);
      if (!finalEdit) {
        if (typingAdvanced) host.typing!.retry();
        return false;
      }

      if (typingAdvanced) {
        // Transfer only after validation succeeds, so retries never consume the origin.
        host.typing!.transfer(origin, snapshot);
        return present(
          snapshot,
          finalEdit,
          () =>
            isSameEligibleSnapshot(snapshot, host.snapshot()) && active?.controller === controller,
        );
      }
      return present(snapshot, finalEdit, () => current(origin, controller));
    }
  }
  /** Publish an already computed edit only while its complete source snapshot is current. */
  function publish(source: ForegroundSnapshot, candidate: ForegroundEdit): boolean {
    const snapshot = capture(source)!;
    const edit = normalizeEdit(candidate, snapshot);
    if (
      disposed ||
      !eligible(snapshot) ||
      !edit ||
      !isSameEligibleSnapshot(snapshot, host.snapshot())
    )
      return false;

    // Detach old work before invoking callbacks, which may publish newer work.
    generation++;
    const publication = generation;
    cancelTimer();
    const previous = active;
    const oldPreview = preview;
    active = undefined;
    preview = undefined;
    let cleared = true;
    try {
      if (oldPreview) host.clear();
    } catch {
      cleared = false;
    } finally {
      previous?.typing?.resolve();
      previous?.controller.abort();
    }
    if (
      !cleared ||
      disposed ||
      generation !== publication ||
      !isSameEligibleSnapshot(snapshot, host.snapshot())
    )
      return false;
    return present(
      snapshot,
      edit,
      () =>
        !disposed &&
        generation === publication &&
        isSameEligibleSnapshot(snapshot, host.snapshot()),
    );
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
    if (preview !== value) return false;
    if (disposed || !isSameEligibleSnapshot(expected, next)) {
      invalidate();
      return false;
    }
    return present(
      next!,
      value.edit,
      () => !disposed && isSameEligibleSnapshot(next!, host.snapshot()),
    );
  }

  function contextExited() {
    cancelTimer();
    const setting = host.contextExitDelay;
    const delay = setting === true ? 1500 : setting;
    // Node treats delays above its timer limit as 1 ms.
    if (
      disposed ||
      typeof delay !== "number" ||
      !Number.isFinite(delay) ||
      delay < 0 ||
      delay > 2_147_483_647
    )
      return;
    const snapshot = capture(host.snapshot());
    if (!eligible(snapshot)) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed && isSameEligibleSnapshot(snapshot, host.snapshot())) {
        if (host.contextExitTrigger) host.contextExitTrigger();
        else void trigger("automatic");
      }
    }, delay);
  }

  function dispose() {
    disposed = true;
    invalidate();
  }
  return {
    trigger,
    publish,
    invalidate,
    accept,
    navigate,
    contextExited,
    dispose,
    typing,
    typingSelection,
    canRetainTyping: () => !!active?.typing,
    continuationCurrent,
  };
}
