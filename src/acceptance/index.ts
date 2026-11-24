import { randomUUID } from "node:crypto";
import type { HistoryRecord } from "../history";
import type { ForegroundEdit, ForegroundSnapshot } from "../lifecycle";

declare const generationIdBrand: unique symbol;
type GenerationId = string & { readonly [generationIdBrand]: true };

const createGenerationId = (): GenerationId => randomUUID() as GenerationId;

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

function same(a: ForegroundSnapshot, b: ForegroundSnapshot | undefined): boolean {
  return (
    !!b &&
    a.selection.start === b.selection.start &&
    a.selection.end === b.selection.end &&
    (Object.keys(a) as (keyof ForegroundSnapshot)[]).every(
      (key) => key === "selection" || a[key] === b[key],
    )
  );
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

/** Coordinates acceptance-specific state around the foreground coordinator. */
export function createAcceptanceController(host: AcceptanceHost) {
  let preview: AcceptanceSuggestion | undefined;
  let queue: AcceptanceSuggestion[] = [];
  let accepted:
    | { uri: string; version: number; text: string; start: number; end: number }
    | undefined;
  let busy = false;
  let disposed = false;
  // Invalidation replaces this ID so a pending acceptance cannot publish obsolete queued work.
  let generationId = createGenerationId();

  /** Call when the foreground coordinator advertises its exact edit. */
  function observePreview(edit: ForegroundEdit, snapshot: ForegroundSnapshot): void {
    if (!disposed && valid(edit, snapshot) && same(snapshot, host.snapshot()))
      preview = capture(edit, snapshot);
    else preview = undefined;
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
    queue = [];
    host.cancelSpeculative();
    host.invalidate();
  }

  async function accept(): Promise<boolean> {
    const value = preview;
    if (disposed || busy || !value || !same(value.snapshot, host.snapshot())) {
      if (!busy && !disposed) invalidate();
      return false;
    }
    busy = true;
    preview = undefined;
    const acceptanceGenerationId = generationId;
    let applied = false;
    try {
      const receipt = await host.accept();
      if (!receipt) {
        if (generationId === acceptanceGenerationId) {
          queue = [];
          host.cancelSpeculative();
        }
        return false;
      }
      applied = true;
      const { snapshot, edit } = value;
      const text = snapshot.text.slice(0, edit.start) + edit.text + snapshot.text.slice(edit.end);
      const after = host.snapshot();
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
        version: receipt.version,
        text,
        start: edit.start,
        end: edit.start + edit.text.length,
      };
      if (
        (!after ||
          after.uri !== snapshot.uri ||
          after.text !== text ||
          after.version !== receipt.version) &&
        generationId === acceptanceGenerationId
      ) {
        queue = [];
      }
      try {
        host.outcome({ kind: "accepted", record });
      } catch {
        // Observers cannot undo an already applied edit.
      }
      if (
        after &&
        after.uri === snapshot.uri &&
        after.editor === snapshot.editor &&
        after.text === text &&
        after.version === receipt.version &&
        !disposed &&
        generationId === acceptanceGenerationId
      ) {
        while (generationId === acceptanceGenerationId && queue.length) {
          const next = queue.shift()!;
          try {
            if (
              same(next.snapshot, host.snapshot()) &&
              allowsAutomatic(next.edit, next.snapshot) &&
              host.publishQueued(next)
            )
              break;
          } catch {
            if (generationId === acceptanceGenerationId) queue = [];
            break;
          }
        }
      }
      return true;
    } catch {
      if (generationId === acceptanceGenerationId) queue = [];
      return applied;
    } finally {
      busy = false;
    }
  }

  function dismiss(): boolean {
    if (disposed) return false;
    const hadPreview = !!preview && same(preview.snapshot, host.snapshot());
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

  return { observePreview, enqueue, accept, dismiss, invalidate, allowsAutomatic, dispose };
}
