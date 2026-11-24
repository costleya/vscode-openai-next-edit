import type { ForegroundEdit, ForegroundSnapshot } from "../../lifecycle/index";

interface InlineDocument<Position> {
  readonly uri: { toString(): string };
  readonly version: number;
  offsetAt(position: Position): number;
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
}

interface InlineHost<Position, Range, Document extends InlineDocument<Position>> {
  activeEditor(): Editor<Document> | undefined;
  register(
    provider: (
      document: Document,
      position: Position,
      token: { readonly isCancellationRequested: boolean },
    ) => InlineItem<Range>[],
  ): Disposable;
  range(position: Position): Range;
  show(): void;
  hide(editor: ForegroundSnapshot["editor"]): void;
}

/** Binds completed lifecycle insertions to the native inline completion provider. */
export function registerInlinePresentation<
  Position,
  Range,
  Document extends InlineDocument<Position>,
>(host: InlineHost<Position, Range, Document>) {
  let preview: { document: Document; snapshot: ForegroundSnapshot; text: string } | undefined;
  let disposed = false;

  const registration = host.register((document, position, token) => {
    const value = preview;
    if (!value || token.isCancellationRequested || document !== value.document) {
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

    return [{ insertText: value.text, range: host.range(position) }];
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

      preview = { document: editor.document, snapshot, text: edit.text };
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
