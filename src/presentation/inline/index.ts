import type { ForegroundEdit, ForegroundSnapshot } from "../../lifecycle/index";
import type { CompletedInsertion } from "../../reuse";
import { reconcileInlineSuggestion, type SelectedCompletion } from "../intellisense";

interface InlineDocument<Position> {
  readonly uri: { toString(): string };
  readonly version: number;
  offsetAt(position: Position): number;
  positionAt(offset: number): Position;
}

interface Editor<Document> {
  readonly document: Document;
  readonly id: ForegroundSnapshot["editor"];
}

interface Disposable {
  dispose(): void;
}

interface InlineItem<Range> {
  insertText: string;
  range: Range;
  command?: { title: string; command: string; arguments: [string] };
}

interface InlineHost<Position, Range, Document extends InlineDocument<Position>> {
  activeEditor(): Editor<Document> | undefined;
  register(
    provider: (
      document: Document,
      position: Position,
      token: { readonly isCancellationRequested: boolean },
      selected?: SelectedCompletion,
    ) => InlineItem<Range>[],
  ): Disposable;
  range(start: Position, end: Position): Range;
  show(): void;
  hide(editor: ForegroundSnapshot["editor"]): void;
  onSelectedCompletionConflict?(): void;
  nativeCommit?: {
    command: string;
    /** Prepare without changing acceptance state. The returned callback must check
     * isCurrent before registering the exact edit and returning its opaque token. */
    prepare(
      candidate: CompletedInsertion,
    ): ((isCurrent: () => boolean) => string | undefined) | undefined;
  };
}

/** Binds completed lifecycle insertions to the native inline completion provider. */
export function registerInlinePresentation<
  Position,
  Range,
  Document extends InlineDocument<Position>,
>(host: InlineHost<Position, Range, Document>) {
  let preview: (CompletedInsertion & { document: Document }) | undefined;
  let disposed = false;

  const registration = host.register((document, position, cancellation, selected) => {
    const value = preview;
    if (!value || cancellation.isCancellationRequested || document !== value.document) {
      return [];
    }

    const editor = host.activeEditor();
    if (
      !editor ||
      editor.document !== document ||
      editor.id !== value.snapshot.editor ||
      document.uri.toString() !== value.snapshot.uri ||
      document.version !== value.snapshot.version ||
      document.offsetAt(position) !== value.snapshot.cursor
    ) {
      return [];
    }

    const edit = reconcileInlineSuggestion(value, selected);
    if (!edit) {
      host.onSelectedCompletionConflict?.();
      return [];
    }

    const item: InlineItem<Range> = {
      insertText: edit.text,
      range: host.range(document.positionAt(edit.start), document.positionAt(edit.end)),
    };
    const nativeCommit = host.nativeCommit;
    if (nativeCommit) {
      const isCurrent = () => preview === value && !cancellation.isCancellationRequested;
      const publish = nativeCommit.prepare({ snapshot: value.snapshot, edit });
      const token = isCurrent() ? publish?.(isCurrent) : undefined;
      if (token === undefined) {
        return [];
      }

      item.command = {
        title: "Acknowledge Inline Completion",
        command: nativeCommit.command,
        arguments: [token],
      };
    }

    return [item];
  });

  function clear() {
    const value = preview;
    if (value) {
      preview = undefined;
      host.hide(value.snapshot.editor);
    }
  }

  return {
    present(edit: ForegroundEdit, snapshot: ForegroundSnapshot) {
      if (disposed) {
        return;
      }

      const editor = host.activeEditor();
      if (
        edit.start !== snapshot.cursor ||
        edit.end !== snapshot.cursor ||
        edit.text.length === 0 ||
        snapshot.selection.start !== snapshot.cursor ||
        snapshot.selection.end !== snapshot.cursor ||
        !editor ||
        editor.id !== snapshot.editor ||
        editor.document.uri.toString() !== snapshot.uri ||
        editor.document.version !== snapshot.version
      ) {
        clear();
        return;
      }

      preview = { document: editor.document, snapshot, edit: { ...edit } };
      host.show();
    },
    clear,
    dispose() {
      if (disposed) {
        return;
      }

      disposed = true;
      clear();
      registration.dispose();
    },
  };
}
