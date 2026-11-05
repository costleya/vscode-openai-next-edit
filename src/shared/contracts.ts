import type { DiagnosticObservation } from "../diagnostics";
import type { ForegroundEdit, ForegroundSnapshot, TriggerKind } from "../lifecycle";

/** A credential-free editor snapshot. All offsets are UTF-16 code units. */
export type EditorSnapshot = ForegroundSnapshot & { readonly workspace: string | undefined };
export type SuggestionResult =
  | { readonly kind: "edit"; readonly edit: ForegroundEdit }
  | { readonly kind: "no-suggestion" };
export type ChangeOrigin = "user" | "assistant" | "undo" | "redo";

export type SessionObservation = DiagnosticObservation &
  Readonly<{
    scopeKind: "manual" | "automatic" | "speculative" | "publication";
    relatedRequestId?: number;
  }>;

/** Optional controlled transport for an editor-host integration fixture. */
export interface SessionDependencies {
  /** Optional credential-free event observer; callback failures never affect the session. */
  observeDiagnostic?(observation: SessionObservation): void | Promise<void>;
  request?(snapshot: EditorSnapshot, signal: AbortSignal): Promise<ForegroundEdit | undefined>;
}
export interface ExtensionSession {
  snapshot(): EditorSnapshot | undefined;
  trigger(kind: TriggerKind): Promise<void>;
  publish(snapshot: ForegroundSnapshot, edit: ForegroundEdit): boolean;
  /** Stage a fully computed candidate for its predicted post-acceptance snapshot. */
  enqueue(snapshot: ForegroundSnapshot, edit: ForegroundEdit): boolean;
  dispose(): void;
}
