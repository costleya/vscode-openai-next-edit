import { randomUUID } from "node:crypto";
import type * as VSCode from "vscode";
import type { DiagnosticCause } from "../../diagnostics";
import { isSameForegroundSnapshot } from "../../lifecycle";
import type { ForegroundEdit, ForegroundSnapshot } from "../../lifecycle";

type NativeItem = VSCode.InlineCompletionItem & {
  isInlineEdit: true;
  showRange: VSCode.Range;
};
const NativeEndReason = { accepted: 0, rejected: 1, ignored: 2 } as const;
type NativeEnd = { kind: number; supersededBy?: VSCode.InlineCompletionItem };

export interface VSCodeEditPreviewOptions {
  vscode: typeof VSCode;
  selector: VSCode.DocumentSelector;
  snapshot(): ForegroundSnapshot | undefined;
  editorForSnapshot(snapshot: ForegroundSnapshot): VSCode.TextEditor | undefined;
  lifecycle: {
    navigate(offset?: number): boolean;
    invalidate(cause: DiagnosticCause): void;
  };
  isContextCurrent?(): boolean;
  /** The editor already applied the edit. Its text is normalized to the document's EOL. */
  onDidAccept(
    edit: ForegroundEdit,
    snapshot: ForegroundSnapshot,
    receipt: { version: number },
  ): void;
}

interface Preview {
  readonly editor: VSCode.TextEditor;
  readonly edit: ForegroundEdit;
  readonly snapshot: ForegroundSnapshot;
  readonly token: string;
  readonly item: NativeItem;
}

function eligible(s: ForegroundSnapshot): boolean {
  return (
    s.enabled &&
    s.focused &&
    !s.snoozed &&
    !s.excluded &&
    !s.readOnly &&
    s.supported &&
    !s.multilineSelection &&
    !s.snippetActive &&
    !s.tooLarge &&
    !s.recentBulkEdit
  );
}

/** Presents lifecycle edits using the proposed VS Code native inline edit surface. */
export function createVSCodeEditPreview(options: VSCodeEditPreviewOptions) {
  const { vscode, lifecycle } = options;
  const changed = new vscode.EventEmitter<void>();
  const commandId = `openaiNextEdit.nativeEditAccepted.${randomUUID()}`;
  let preview: Preview | undefined;
  let pending: Preview | undefined;
  let pendingVersion: number | undefined;
  let navigating = false;
  let preservingReceipt = false;
  let disposed = false;

  function valid(value: Preview): boolean {
    const document = value.editor.document;
    return (
      vscode.window.activeTextEditor === value.editor &&
      eligible(value.snapshot) &&
      options.editorForSnapshot(value.snapshot) === value.editor &&
      isSameForegroundSnapshot(value.snapshot, options.snapshot()) &&
      document.uri.toString() === value.snapshot.uri &&
      document.version === value.snapshot.version &&
      document.getText() === value.snapshot.text
    );
  }

  function expected(value: Preview): boolean {
    const document = value.editor.document;
    const { snapshot, edit } = value;
    return (
      vscode.window.activeTextEditor === value.editor &&
      options.editorForSnapshot(snapshot) === value.editor &&
      document.uri.toString() === snapshot.uri &&
      document.version > snapshot.version &&
      document.getText() ===
        snapshot.text.slice(0, edit.start) + normalizedText(value) + snapshot.text.slice(edit.end)
    );
  }

  function normalizedText(value: Preview): string {
    const eol = value.editor.document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    return value.edit.text.replace(/\r\n|\r|\n/g, eol);
  }

  function normalizedCursor(value: Preview, text: string): number {
    const { start, text: original, postApplyCursor } = value.edit;
    if (postApplyCursor === undefined) return start + text.length;
    if (postApplyCursor <= start) return postApplyCursor;
    if (postApplyCursor >= start + original.length)
      return postApplyCursor + text.length - original.length;
    const eol = value.editor.document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    return start + original.slice(0, postApplyCursor - start).replace(/\r\n|\r|\n/g, eol).length;
  }

  function clear() {
    preview = undefined;
    if (!preservingReceipt) {
      pending = undefined;
      pendingVersion = undefined;
    }
    if (preservingReceipt) return;
    changed.fire();
  }

  function invalidate(cause: DiagnosticCause = "preview-invalidated") {
    lifecycle.invalidate(cause);
  }

  function onChanged(cause: DiagnosticCause) {
    if (pending && (!expected(pending) || pending.editor.document.version !== pendingVersion)) {
      pending = undefined;
      pendingVersion = undefined;
    }
    if (!preview || navigating || valid(preview)) return;
    if (expected(preview)) {
      pending = preview;
      pendingVersion = preview.editor.document.version;
      preservingReceipt = true;
      try {
        invalidate("native-acceptance");
      } finally {
        preservingReceipt = false;
      }
    } else invalidate(cause);
  }

  function selectionChanged(event: VSCode.TextEditorSelectionChangeEvent) {
    const value = preview;
    const current = options.snapshot();
    if (
      value &&
      !navigating &&
      event.textEditor === value.editor &&
      event.kind === undefined &&
      current &&
      !valid(value)
    ) {
      const target = {
        ...value.snapshot,
        cursor: current.cursor,
        selection: { start: current.cursor, end: current.cursor },
      };
      if (isSameForegroundSnapshot(target, current)) {
        navigate(current.cursor);
        return;
      }
    }
    onChanged("selection-change");
  }
  const provider: VSCode.InlineCompletionItemProvider & {
    onDidChange: VSCode.Event<void>;
    handleEndOfLifetime(item: VSCode.InlineCompletionItem, reason: NativeEnd): void;
  } = {
    onDidChange: changed.event,
    provideInlineCompletionItems(document, position, _context, token) {
      const value = preview;
      if (
        !value ||
        token.isCancellationRequested ||
        document !== value.editor.document ||
        document.offsetAt(position) !== value.snapshot.cursor ||
        !valid(value)
      )
        return [];
      if (options.isContextCurrent && !options.isContextCurrent()) return [];
      return [value.item];
    },
    handleEndOfLifetime(item: VSCode.InlineCompletionItem, reason: NativeEnd) {
      if (reason.kind === NativeEndReason.accepted) return;
      if (reason.kind !== NativeEndReason.rejected && reason.kind !== NativeEndReason.ignored)
        return;
      if (
        reason.kind === NativeEndReason.ignored &&
        preview &&
        reason.supersededBy === preview.item
      )
        return;
      if (pending?.item === item) {
        pending = undefined;
        pendingVersion = undefined;
      }
      if (preview?.item === item)
        invalidate(
          reason.kind === NativeEndReason.rejected ? "suggestion-dismissed" : "preview-invalidated",
        );
    },
  };
  const register = vscode.languages.registerInlineCompletionItemProvider as (
    selector: VSCode.DocumentSelector,
    provider: VSCode.InlineCompletionItemProvider,
    metadata: { displayName: string },
  ) => VSCode.Disposable;
  let registration: VSCode.Disposable;
  try {
    registration = register(options.selector, provider, { displayName: "OpenAI Next Edit" });
  } catch (error) {
    changed.dispose();
    if (
      error instanceof Error &&
      error.message.includes("CANNOT use API proposal: inlineCompletionsAdditions")
    ) {
      void vscode.window.showErrorMessage(
        'OpenAI Next Edit needs VS Code’s proposed API for native edit previews. Add "costleya.openai-next-edit" to "enable-proposed-api" in Preferences: Configure Runtime Arguments, then fully quit and reopen VS Code.',
      );
    }
    throw error;
  }
  const accepted = vscode.commands.registerCommand(commandId, (token: unknown) => {
    const value = pending ?? preview;
    if (
      !value ||
      token !== value.token ||
      !expected(value) ||
      (pending === value && value.editor.document.version !== pendingVersion)
    )
      return;
    pending = undefined;
    pendingVersion = undefined;
    if (preview === value) {
      preservingReceipt = true;
      try {
        invalidate("native-acceptance");
      } finally {
        preservingReceipt = false;
      }
      pending = undefined;
    }
    const text = normalizedText(value);
    const cursorOffset = normalizedCursor(value, text);
    const cursor = value.editor.document.positionAt(cursorOffset);
    value.editor.selection = new vscode.Selection(cursor, cursor);
    changed.fire();
    options.onDidAccept(
      {
        ...value.edit,
        text,
        ...(value.edit.postApplyCursor === undefined ? {} : { postApplyCursor: cursorOffset }),
      },
      value.snapshot,
      { version: value.editor.document.version },
    );
  });
  const subscriptions = [
    registration,
    accepted,
    vscode.window.onDidChangeActiveTextEditor(() => onChanged("active-editor-change")),
    vscode.window.onDidChangeTextEditorSelection(selectionChanged),
    vscode.workspace.onDidChangeTextDocument(() => onChanged("document-change")),
    vscode.window.onDidChangeWindowState((state) => {
      if (!state.focused) {
        pending = undefined;
        pendingVersion = undefined;
        if (preview) invalidate("window-focus-change");
      }
    }),
  ];
  function present(edit: ForegroundEdit, snapshot: ForegroundSnapshot) {
    if (disposed) throw new Error("Preview is disposed");
    const editor = options.editorForSnapshot(snapshot);
    if (
      !editor ||
      !eligible(snapshot) ||
      vscode.window.activeTextEditor !== editor ||
      !isSameForegroundSnapshot(snapshot, options.snapshot()) ||
      editor.document.uri.toString() !== snapshot.uri ||
      editor.document.version !== snapshot.version ||
      editor.document.getText() !== snapshot.text ||
      !Number.isSafeInteger(edit.start) ||
      !Number.isSafeInteger(edit.end) ||
      edit.start < 0 ||
      edit.start > edit.end ||
      edit.end > snapshot.text.length ||
      typeof edit.text !== "string"
    ) {
      clear();
      throw new Error("Preview snapshot or edit is invalid");
    }
    const old = preview;
    if (
      navigating &&
      old &&
      old.editor === editor &&
      old.edit.start === edit.start &&
      old.edit.end === edit.end &&
      old.edit.text === edit.text &&
      old.edit.postApplyCursor === edit.postApplyCursor &&
      isSameForegroundSnapshot(old.snapshot, {
        ...snapshot,
        cursor: old.snapshot.cursor,
        selection: old.snapshot.selection,
      })
    ) {
      preview = { ...old, snapshot: { ...snapshot, selection: { ...snapshot.selection } } };
      return;
    }
    const token = randomUUID();
    const previousLineEnd =
      edit.start > 0 && snapshot.text[edit.start - 1] === "\n"
        ? edit.start - (snapshot.text[edit.start - 2] === "\r" ? 2 : 1)
        : edit.start;
    const range = new vscode.Range(
      editor.document.positionAt(edit.start),
      editor.document.positionAt(edit.end),
    );
    const item: NativeItem = {
      insertText: edit.text,
      range,
      isInlineEdit: true,
      showRange: new vscode.Range(
        editor.document.positionAt(Math.min(snapshot.cursor, previousLineEnd)),
        editor.document.positionAt(Math.max(snapshot.cursor, edit.end)),
      ),
      command: { command: commandId, title: "Record accepted edit", arguments: [token] },
    };
    preview = {
      editor,
      edit: { ...edit },
      snapshot: { ...snapshot, selection: { ...snapshot.selection } },
      token,
      item,
    };
    pending = undefined;
    pendingVersion = undefined;
    changed.fire();
    void vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  }

  function reveal(offset: number) {
    const value = preview;
    if (
      !value ||
      !valid(value) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > value.snapshot.text.length
    )
      throw new Error("Preview is no longer current");
    const position = value.editor.document.positionAt(offset);
    value.editor.selection = new vscode.Selection(position, position);
    value.editor.revealRange(new vscode.Range(position, position));
  }

  function navigate(offset?: number): boolean {
    if (disposed) return false;
    navigating = true;
    try {
      return lifecycle.navigate(offset);
    } catch {
      invalidate();
      return false;
    } finally {
      navigating = false;
      onChanged("preview-invalidated");
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clear();
    subscriptions.forEach((value) => value.dispose());
    changed.dispose();
  }
  return { present, clear, reveal, navigate, dispose };
}
