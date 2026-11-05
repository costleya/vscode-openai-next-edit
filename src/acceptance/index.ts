import { randomUUID } from "node:crypto";
import type { HistoryRecord } from "../history";
import { isSameForegroundSnapshot } from "../lifecycle";
import type { ForegroundEdit, ForegroundSnapshot } from "../lifecycle";

declare const generationIdBrand: unique symbol;
type GenerationId = string & { readonly [generationIdBrand]: true };

const createGenerationId = (): GenerationId => randomUUID() as GenerationId;

declare const previewTokenBrand: unique symbol;
export type AcceptancePreviewToken = string & { readonly [previewTokenBrand]: true };
let nextPreviewToken = 0n;

export interface NativeAcceptanceEvidence {
  readonly before: ForegroundSnapshot;
  readonly after: ForegroundSnapshot;
  readonly edit: ForegroundEdit;
}

/** The host sets this context only while its exact preview is eligible. */
export const ACCEPTANCE_CONTEXT = "openaiNextEdit.suggestionVisible";
export const ACCEPTANCE_COMMANDS = {
  accept: "openaiNextEdit.acceptSuggestion",
  dismiss: "openaiNextEdit.dismissSuggestion",
} as const;

/** Merge these into the extension manifest and register both commands with the controller. */
export const ACCEPTANCE_CONTRIBUTIONS = {
  commands: [
    { command: ACCEPTANCE_COMMANDS.accept, title: "OpenAI Next Edit: Accept Suggestion" },
    { command: ACCEPTANCE_COMMANDS.dismiss, title: "OpenAI Next Edit: Dismiss Suggestion" },
  ],
  keybindings: [
    {
      command: ACCEPTANCE_COMMANDS.accept,
      key: "tab",
      when: "editorTextFocus && openaiNextEdit.suggestionVisible && !editorHasSelection && !inSnippetMode && !suggestWidgetVisible",
    },
    {
      command: ACCEPTANCE_COMMANDS.accept,
      key: "alt+tab",
      when: "editorTextFocus && openaiNextEdit.suggestionVisible && !editorHasSelection && !inSnippetMode && suggestWidgetVisible",
    },
    {
      command: ACCEPTANCE_COMMANDS.accept,
      key: "alt+l",
      linux: "alt+l",
      when: "isLinux && editorTextFocus && openaiNextEdit.suggestionVisible && !editorHasSelection && !inSnippetMode && suggestWidgetVisible",
    },
    {
      command: ACCEPTANCE_COMMANDS.dismiss,
      key: "escape",
      when: "editorTextFocus && openaiNextEdit.suggestionVisible && !suggestWidgetVisible",
    },
  ],
} as const;

export interface AcceptanceSuggestion {
  readonly edit: ForegroundEdit;
  readonly snapshot: ForegroundSnapshot;
}

export type AcceptanceOutcome =
  | { readonly kind: "accepted"; readonly record: HistoryRecord }
  | { readonly kind: "dismissed" };

/** The foreground coordinator owns preview and application. publishQueued must pass the
 * candidate through that owner's own eligibility and stale-snapshot checks. */
export interface AcceptanceHost {
  snapshot(): ForegroundSnapshot | undefined;
  /** A successful atomic apply returns the resulting document version, captured at mutation. */
  accept():
    | false
    | { readonly version: number }
    | PromiseLike<false | { readonly version: number }>;
  invalidate(): void;
  cancelSpeculative(): void;
  publishQueued(suggestion: AcceptanceSuggestion): boolean;
  outcome(outcome: AcceptanceOutcome): void;
}

function valid(edit: ForegroundEdit, snapshot: ForegroundSnapshot): boolean {
  return (
    Number.isSafeInteger(edit.start) &&
    Number.isSafeInteger(edit.end) &&
    edit.start >= 0 &&
    edit.start <= edit.end &&
    edit.end <= snapshot.text.length &&
    typeof edit.text === "string" &&
    snapshot.text.slice(edit.start, edit.end) !== edit.text
  );
}

function capture(edit: ForegroundEdit, snapshot: ForegroundSnapshot): AcceptanceSuggestion {
  return {
    edit: Object.freeze({ ...edit }),
    snapshot: Object.freeze({ ...snapshot, selection: Object.freeze({ ...snapshot.selection }) }),
  };
}

function resultText({ snapshot, edit }: AcceptanceSuggestion): string {
  return snapshot.text.slice(0, edit.start) + edit.text + snapshot.text.slice(edit.end);
}

/** Coordinates acceptance-specific state around the foreground coordinator. */
export function createAcceptanceController(host: AcceptanceHost) {
  let preview: AcceptanceSuggestion | undefined;
  let token: AcceptancePreviewToken | undefined;
  let queue: AcceptanceSuggestion[] = [];
  let accepted:
    | { uri: string; version: number; text: string; start: number; end: number }
    | undefined;
  let pending: { suggestion: AcceptanceSuggestion; generationId: GenerationId } | undefined;
  let publishing = false;
  let disposed = false;
  // Invalidation replaces this ID so a pending acceptance cannot publish obsolete queued work.
  let generationId = createGenerationId();

  /** Call when the foreground coordinator advertises its exact edit. */
  function observePreview(
    edit: ForegroundEdit,
    snapshot: ForegroundSnapshot,
    isCurrent?: () => boolean,
  ): AcceptancePreviewToken | undefined {
    const observedGeneration = generationId;
    const eligible =
      !disposed && valid(edit, snapshot) && isSameForegroundSnapshot(snapshot, host.snapshot());
    // A native request that cannot return an item must leave the observed preview intact.
    if (
      isCurrent &&
      (!eligible || generationId !== observedGeneration || (pending && !publishing) || !isCurrent())
    )
      return undefined;
    const pendingEdit = pending?.suggestion.edit;
    const samePendingSnapshot =
      pending?.generationId === generationId &&
      isSameForegroundSnapshot(snapshot, pending.suggestion.snapshot);
    if (pending && !publishing) {
      if (
        !eligible ||
        (samePendingSnapshot &&
          pendingEdit?.start === edit.start &&
          pendingEdit.end === edit.end &&
          pendingEdit.text === edit.text &&
          pendingEdit.postApplyCursor === edit.postApplyCursor)
      )
        return undefined;
    }
    if (!pending || publishing || !samePendingSnapshot) generationId = createGenerationId();
    preview = eligible ? capture(edit, snapshot) : undefined;
    token =
      eligible && (!pending || publishing)
        ? (`acceptance-${++nextPreviewToken}` as AcceptancePreviewToken)
        : undefined;
    return token;
  }

  /** Save a computed follow-up for the document state expected after acceptance.
   * Acceptance publishes it only if that complete snapshot matches the live editor.
   * This stores a copy without displaying it or requesting another inference. */
  function enqueue(edit: ForegroundEdit, snapshot: ForegroundSnapshot): boolean {
    if (disposed || !valid(edit, snapshot)) return false;
    queue.push(capture(edit, snapshot));
    return true;
  }

  function invalidate(): void {
    generationId = createGenerationId();
    preview = undefined;
    token = undefined;
    queue = [];
    host.cancelSpeculative();
    host.invalidate();
  }

  function finish(
    value: AcceptanceSuggestion,
    version: number,
    acceptanceGenerationId: GenerationId,
    text = resultText(value),
  ): void {
    const { snapshot, edit } = value;
    const record: HistoryRecord = {
      fileId: snapshot.uri,
      beforeText: snapshot.text,
      afterText: text,
      kind: "assistant",
      changes: [
        {
          offset: edit.start,
          removedText: snapshot.text.slice(edit.start, edit.end),
          insertedText: edit.text,
        },
      ],
    };
    accepted = {
      uri: snapshot.uri,
      version,
      text,
      start: edit.start,
      end: edit.start + edit.text.length,
    };
    try {
      host.outcome({ kind: "accepted", record });
    } catch {
      // Observers cannot undo an already applied edit.
    }
    const after = host.snapshot();
    if (
      (!after || after.uri !== snapshot.uri || after.text !== text || after.version !== version) &&
      generationId === acceptanceGenerationId
    ) {
      queue = [];
    }
    if (
      after &&
      after.uri === snapshot.uri &&
      after.editor === snapshot.editor &&
      after.text === text &&
      after.version === version &&
      !disposed &&
      generationId === acceptanceGenerationId
    ) {
      while (generationId === acceptanceGenerationId && queue.length) {
        const next = queue.shift()!;
        try {
          if (
            isSameForegroundSnapshot(next.snapshot, host.snapshot()) &&
            allowsAutomatic(next.edit, next.snapshot)
          ) {
            publishing = true;
            try {
              if (host.publishQueued(next)) break;
            } finally {
              publishing = false;
            }
          }
        } catch {
          if (generationId === acceptanceGenerationId) queue = [];
          break;
        }
      }
    }
  }

  function begin(suggestion: AcceptanceSuggestion): GenerationId {
    pending = { suggestion, generationId };
    preview = undefined;
    token = undefined;
    return generationId;
  }

  async function accept(): Promise<boolean> {
    if (disposed || pending) return false;
    const value = preview;
    if (!value || !isSameForegroundSnapshot(value.snapshot, host.snapshot())) {
      invalidate();
      return false;
    }
    const acceptanceGenerationId = begin(value);
    let applied = false;
    try {
      const receipt = await host.accept();
      if (!receipt) {
        if (generationId === acceptanceGenerationId && !preview) {
          queue = [];
          host.cancelSpeculative();
        }
        return false;
      }
      applied = true;
      if (generationId === acceptanceGenerationId) preview = undefined;
      finish(value, receipt.version, acceptanceGenerationId);
      return true;
    } catch {
      if (generationId === acceptanceGenerationId && !preview) queue = [];
      return applied;
    } finally {
      pending = undefined;
    }
  }

  /** Acknowledge a native mutation already applied by the editor. */
  function acknowledgeNative(candidate: string, evidence: NativeAcceptanceEvidence): boolean {
    const value = preview;
    if (disposed || pending || !value || !token || candidate !== token) return false;
    const { snapshot, edit } = value;
    const { before, after } = evidence;
    const expected = resultText(value);
    const cursor = edit.postApplyCursor ?? edit.start + edit.text.length;
    if (
      !isSameForegroundSnapshot(snapshot, before) ||
      evidence.edit.start !== edit.start ||
      evidence.edit.end !== edit.end ||
      evidence.edit.text !== edit.text ||
      after.uri !== snapshot.uri ||
      after.editor !== snapshot.editor ||
      !Number.isSafeInteger(after.version) ||
      after.version <= snapshot.version ||
      after.text !== expected ||
      after.cursor !== cursor ||
      after.selection.start !== cursor ||
      after.selection.end !== cursor ||
      !isSameForegroundSnapshot(after, host.snapshot())
    ) {
      invalidate();
      return false;
    }
    const acceptanceGenerationId = begin(value);
    try {
      try {
        host.cancelSpeculative();
        if (generationId === acceptanceGenerationId && !disposed) host.invalidate();
      } catch {
        if (generationId === acceptanceGenerationId) queue = [];
      }
      finish(value, after.version, acceptanceGenerationId, expected);
    } catch {
      if (generationId === acceptanceGenerationId) queue = [];
    } finally {
      pending = undefined;
    }
    return true;
  }

  function dismiss(): boolean {
    if (disposed) return false;
    const hadPreview = !!preview && isSameForegroundSnapshot(preview.snapshot, host.snapshot());
    invalidate();
    if (hadPreview) host.outcome({ kind: "dismissed" });
    return hadPreview;
  }

  /** Call only for automatic results; explicit manual requests bypass this guard. */
  function allowsAutomatic(edit: ForegroundEdit, snapshot: ForegroundSnapshot): boolean {
    if (
      !accepted ||
      snapshot.uri !== accepted.uri ||
      snapshot.version !== accepted.version ||
      snapshot.text !== accepted.text
    )
      return true;
    if (!valid(edit, snapshot)) return false;
    // A deletion has an empty accepted span; an insertion at its position also rewrites it.
    return (
      !(edit.start < accepted.end && edit.end > accepted.start) &&
      !(edit.start === edit.end && edit.start > accepted.start && edit.start < accepted.end) &&
      !(
        accepted.start === accepted.end &&
        edit.start <= accepted.start &&
        edit.end >= accepted.start
      )
    );
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    invalidate();
    accepted = undefined;
  }

  return {
    observePreview,
    enqueue,
    accept,
    acknowledgeNative,
    dismiss,
    invalidate,
    allowsAutomatic,
    dispose,
  };
}
