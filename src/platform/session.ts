import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import type * as VSCode from "vscode";
import { createAcceptanceController, ACCEPTANCE_COMMANDS, ACCEPTANCE_CONTEXT } from "../acceptance";
import { createAnticipationCoordinator } from "../anticipation";
import {
  activeContextWindow,
  collectContext,
  contextDiagnostics,
  DEFERRED_DOCUMENT,
  defaultActivePrefixCodeUnits,
  defaultActiveSuffixCodeUnits,
  isAllowed,
  type OutboundContext,
  type TextRange,
} from "../context";
import { getGitContextState } from "../context/git";
import {
  createSuggestionControls,
  createVSCodeControlsHost,
  type VSCodeControlsOptions,
} from "../controls";
import { compareReplacementDiagnostics } from "../completion/syntax-gate";
import { requestCompletionResult, type CompletionResult } from "../completion";
import { createVSCodeCredentialProvider } from "../credentials";
import {
  createDiagnostics,
  DIAGNOSTIC_DOCUMENT_SCHEME,
  isDiagnosticDocument,
  type DiagnosticCause,
  type DiagnosticScope,
  type DiagnosticReason,
} from "../diagnostics";
import {
  generateCursorEdit,
  generateNextEdit,
  generateNextEdits,
  minimalChange,
  minimizeCursorEdit,
  type NextEdit,
} from "../edits";
import {
  HistoryTracker,
  type HistoryRecord,
  type HistoryEvent,
  type HistoryReceipt,
} from "../history";
import {
  createForegroundCoordinator,
  isForegroundEligible,
  isSameForegroundSnapshot,
  type ForegroundEdit,
  type ForegroundSnapshot,
  type TriggerKind,
} from "../lifecycle";
import { registerInlinePresentation } from "../presentation/inline";
import { createVSCodeEditPreview } from "../presentation/edits";
import { createModelProvider, modelForRoute, type ProviderOutcome } from "../provider";
import { requestShortlist } from "../provider/decisions";
import { reuseCompletion, type CompletedInsertion } from "../reuse";
import { chooseIntent } from "../routing";
import type {
  EditorSnapshot,
  ExtensionSession,
  SessionDependencies,
  SessionObservation,
  SuggestionResult,
} from "../shared/contracts";
import { lookupIntelliSense } from "./intellisense";
import { missingImportCursor } from "./missing-import";

function providerReason(status: Exclude<ProviderOutcome["status"], "completed">): DiagnosticReason {
  switch (status) {
    case "authentication":
      return "authentication-error";
    case "rate_limited":
      return "rate-limit";
    case "timeout":
      return "timeout";
    case "cancelled":
      return "cancelled";
    case "refused":
      return "refusal";
    case "malformed":
    case "incomplete":
      return "invalid-response";
    case "busy":
    case "api_error":
    case "transport_error":
      return "transport-error";
  }
}

function logIdentifier(value: string): string {
  return /^[A-Za-z0-9_.:-]+$/.test(value) ? value : JSON.stringify(value);
}

export function createSession(
  v: typeof VSCode,
  context: Pick<VSCode.ExtensionContext, "subscriptions" | "workspaceState">,
  dependencies: SessionDependencies,
): ExtensionSession {
  const subscriptions: VSCode.Disposable[] = [];
  const logs = v.window.createOutputChannel("OpenAI Next Edit");
  subscriptions.push(logs);
  let history: HistoryTracker;
  const editorIds = new WeakMap<VSCode.TextEditor, number>();
  const observedDocuments = new WeakMap<VSCode.TextDocument, { version: number; text: string }>();
  let nextEditor = 0,
    invalidationEpoch = 0,
    revision = 0,
    credentialRevision = 0,
    disposed = false;
  const recentKey = "openaiNextEdit.recentFiles";
  const storedRecent = context.workspaceState.get<unknown>(recentKey);
  let recent: string[] = Array.isArray(storedRecent)
    ? storedRecent
        .slice(0, 50)
        .filter((item): item is string => typeof item === "string" && item.length <= 8192)
    : [];
  type ScopeMetadata = { kind: SessionObservation["scopeKind"]; relatedRequestId?: number };
  const scopeMetadata = new WeakMap<DiagnosticScope, ScopeMetadata>();
  const diagnostics = createDiagnostics({
    observe: (event, emittingScope) => {
      if (!disposed) {
        const { requestId, stage, route, reason, cause, elapsedMs, ...details } = event;
        const fields = [
          `request=${requestId}`,
          `stage=${stage}`,
          route && `route=${route}`,
          reason && `reason=${reason}`,
          cause && `cause=${cause}`,
          `elapsedMs=${Math.round(elapsedMs)}`,
        ];
        for (const key of [
          "requestCount",
          "inputTokens",
          "outputTokens",
          "cachedInputTokens",
        ] as const) {
          const value = details[key];
          if (value !== undefined) fields.push(`${key}=${value}`);
        }
        logs.appendLine(fields.filter(Boolean).join(" "));
      }
      const metadata = scopeMetadata.get(emittingScope);
      if (!metadata || !dependencies.observeDiagnostic) return;
      try {
        const result = dependencies.observeDiagnostic(
          Object.freeze({
            ...event,
            scopeKind: metadata.kind,
            ...(metadata.relatedRequestId === undefined
              ? {}
              : { relatedRequestId: metadata.relatedRequestId }),
          }),
        );
        if (result) void Promise.resolve(result).catch(() => {});
      } catch {
        /* Observers cannot affect session behavior. */
      }
    },
  });
  function beginScope(kind: ScopeMetadata["kind"]): DiagnosticScope {
    const result = diagnostics.begin();
    scopeMetadata.set(result, { kind });
    return result;
  }
  const invalidatedScopes = new WeakSet<DiagnosticScope>();
  let invalidationCause: DiagnosticCause | undefined;
  // Acceptance and abort listeners invalidate synchronously. Carry the source
  // through those callbacks without leaking it into later asynchronous work.
  function withInvalidationCause<T>(cause: DiagnosticCause, action: () => T): T {
    const previous = invalidationCause;
    invalidationCause = cause;
    try {
      return action();
    } finally {
      invalidationCause = previous;
    }
  }
  function invalidateFor(cause: DiagnosticCause): void {
    withInvalidationCause(cause, acceptance.invalidate);
  }
  function recordInvalidation(
    target: DiagnosticScope | undefined,
    reason: "cancelled" | "stale",
    cause = invalidationCause ?? (reason === "cancelled" ? "request-aborted" : "context-stale"),
  ) {
    if (!target || invalidatedScopes.has(target)) return;
    invalidatedScopes.add(target);
    target.record("invalidation", { reason, cause });
  }
  let scope: DiagnosticScope | undefined;
  let pendingTrigger:
    | {
        snapshot: EditorSnapshot;
        scope: DiagnosticScope;
        promise: Promise<void>;
        sequence?: Sequence;
        insertedSpan?: TextRange;
      }
    | undefined;
  let previewScope: DiagnosticScope | undefined;
  let publicationScope: DiagnosticScope | undefined;
  const attemptScopes = new WeakMap<ForegroundSnapshot, DiagnosticScope>();
  const continuationAttempts = new WeakSet<ForegroundSnapshot>();
  const cursorEditAttempts = new WeakSet<ForegroundSnapshot>();
  const remainderAttempts = new WeakSet<ForegroundSnapshot>();
  let previewContinuation = false;
  let continuationValidated = false;
  let continuationValidationPending: AbortSignal | undefined;
  let remainderContinuation = false;
  let publicationContinuation = false;
  let publicationRemainder = false;
  const diagnosticChanges = new v.EventEmitter<VSCode.Uri>();
  const diagnosticUri = v.Uri.parse(`${DIAGNOSTIC_DOCUMENT_SCHEME}:/suggestions.jsonl`);
  let scheduledBlankSelection: ForegroundSnapshot | undefined;
  subscriptions.push(
    diagnosticChanges,
    v.workspace.registerTextDocumentContentProvider(DIAGNOSTIC_DOCUMENT_SCHEME, {
      onDidChange: diagnosticChanges.event,
      provideTextDocumentContent: () => diagnostics.render(),
    }),
    v.commands.registerCommand("openaiNextEdit.showDiagnostics", async () => {
      diagnosticChanges.fire(diagnosticUri);
      await v.window.showTextDocument(await v.workspace.openTextDocument(diagnosticUri));
    }),
  );
  let current: CompletedInsertion | undefined;
  let nativeItem: object | undefined;
  let inlineBlockedByWidget = false;
  let presentationGeneration = 0;
  let displayedGeneration: number | undefined;
  const nativeItems = new WeakMap<object, number>();
  let nativeCandidate: CompletedInsertion | undefined;
  let nativeToken: string | undefined;
  let acknowledgingNative = false;
  let acceptingCommand = false;
  let suppressAcceptanceSpeculation = false;
  let preserveSpeculation = false;
  let commandCandidate: CompletedInsertion | undefined;
  type ClosedStamp = {
    uri: string;
    path: string;
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
  };
  const contextStamps = new WeakMap<OutboundContext, readonly ClosedStamp[]>();
  const attemptStamps = new WeakMap<ForegroundSnapshot, readonly ClosedStamp[]>();
  let previewStamps: readonly ClosedStamp[] | undefined;
  let validatingRemainder:
    | { candidate: CompletedInsertion; stamps?: readonly ClosedStamp[]; epoch: number }
    | undefined;
  async function validateRemainder(candidate: CompletedInsertion, stamps?: readonly ClosedStamp[]) {
    const pending = { candidate, stamps, epoch: invalidationEpoch };
    validatingRemainder = pending;
    try {
      return await compareReplacementDiagnostics({
        source: candidate.snapshot.text,
        start: candidate.edit.start,
        end: candidate.edit.end,
        insertion: candidate.edit.text,
        languageId: candidate.snapshot.languageId,
      });
    } finally {
      if (validatingRemainder === pending) validatingRemainder = undefined;
    }
  }
  let publicationStamps: readonly ClosedStamp[] | undefined;
  let commandStamps: readonly ClosedStamp[] | undefined;
  let commandStampGeneration = 0;
  type ExpectedSelection = {
    editor: ForegroundSnapshot["editor"];
    version: number;
    cursor: number;
    insertionStart?: number;
  };
  let navigationExpected: ExpectedSelection | undefined;
  type NativeEvidence = {
    before: ForegroundSnapshot;
    uri: string;
    edit: ForegroundEdit;
    token: string;
    receipt: HistoryReceipt | undefined;
    tracker: HistoryTracker;
    selected: boolean;
    diagnostic: DiagnosticScope | undefined;
    stamps: readonly ClosedStamp[] | undefined;
  };
  let nativeEvidence: NativeEvidence | undefined;
  type RetiredEvidence = Pick<
    NativeEvidence,
    "receipt" | "tracker" | "selected" | "diagnostic" | "stamps" | "uri"
  >;
  const nativeReceipts = new Map<string, NativeEvidence | RetiredEvidence>();
  function retireNative() {
    const evidence = nativeEvidence;
    nativeEvidence = undefined;
    if (!evidence) return;
    if (!evidence.receipt) {
      nativeReceipts.delete(evidence.token);
      return;
    }
    nativeReceipts.set(evidence.token, {
      receipt: evidence.receipt,
      uri: evidence.uri,
      tracker: evidence.tracker,
      selected: evidence.selected,
      diagnostic: evidence.diagnostic,
      stamps: evidence.stamps,
    });
  }
  let pendingReuse:
    | {
        candidate: CompletedInsertion;
        changes: ForegroundEdit[];
        diagnostic: DiagnosticScope | undefined;
        stamps: readonly ClosedStamp[] | undefined;
        continuation: boolean;
      }
    | undefined;
  let applying = false,
    appliedVersion: number | undefined;
  let pendingApply: CompletedInsertion | undefined;
  const automaticDelayMs = 300;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  type InsertionArrival = { snapshot: ForegroundSnapshot; span: TextRange };
  let automaticIntent: { insertion?: InsertionArrival } | undefined;
  let diagnosticProjection: string | undefined;
  let documentSelectionPending:
    | (ExpectedSelection & {
        interimDeadline?: number;
      })
    | undefined;
  function insertionArrival(
    snapshot: ForegroundSnapshot,
    expected: Pick<ExpectedSelection, "insertionStart" | "cursor">,
  ): InsertionArrival | undefined {
    const { insertionStart, cursor: end } = expected;
    const { cursor, selection } = snapshot;
    if (
      insertionStart !== undefined &&
      insertionStart < cursor &&
      cursor < end &&
      selection.start === cursor &&
      selection.end === cursor
    )
      return { snapshot, span: { start: insertionStart, end } };
    return undefined;
  }
  function expectedAfterChange(
    snapshot: ForegroundSnapshot,
    placement: Pick<ExpectedSelection, "insertionStart" | "cursor">,
    arrival?: InsertionArrival,
  ): ExpectedSelection {
    const cursor = arrival ? snapshot.cursor : placement.cursor;
    return {
      editor: snapshot.editor,
      version: snapshot.version,
      cursor,
      insertionStart:
        snapshot.selection.start === cursor && snapshot.selection.end === cursor
          ? undefined
          : placement.insertionStart,
    };
  }
  function settleUnreportedInsertion(
    live: ForegroundSnapshot,
    expected: ExpectedSelection | undefined,
  ): InsertionArrival | undefined {
    if (
      expected?.insertionStart === undefined ||
      live.editor !== expected.editor ||
      live.version !== expected.version ||
      live.selection.start !== live.cursor ||
      live.selection.end !== live.cursor
    )
      return undefined;
    const arrival = insertionArrival(live, expected);
    if (arrival || live.cursor === expected.cursor) {
      documentSelectionPending = undefined;
      // A later duplicate notification can still arrive for the observed caret.
      navigationExpected = expectedAfterChange(live, expected, arrival);
    }
    return arrival;
  }
  let bulkUntil = 0;
  const config = () => v.workspace.getConfiguration("openaiNextEdit");
  const numberSetting = (name: string, fallback: number, max: number) => {
    const value = config().get<unknown>(name, fallback);
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max
      ? value
      : fallback;
  };
  let historyRecordsLimit = numberSetting("historyRecords", 15, 1000);
  let historyCharactersLimit = numberSetting("historyCharacters", 12000, 1_000_000);
  const createHistory = () =>
    new HistoryTracker({ maxRecords: historyRecordsLimit, maxCharacters: historyCharactersLimit });
  let historyRevision = 0;
  history = createHistory();
  const workspaceFolders = () => v.workspace.workspaceFolders ?? [];
  const roots = () => workspaceFolders().map((folder) => folder.uri.toString());
  const exclusions = () => {
    const value = config().get<unknown>("exclusions", []);
    return Array.isArray(value) && value.every((x) => typeof x === "string")
      ? (value as string[])
      : ["**"];
  };
  const approvedPath = (uri: VSCode.Uri): string | undefined => {
    const folders = workspaceFolders();
    const patterns = exclusions();
    if (
      uri.scheme !== "file" ||
      !isAllowed(
        uri.toString(),
        folders.map((folder) => folder.uri.toString()),
        patterns,
        "existing",
      )
    )
      return undefined;
    try {
      const actual = realpathSync(uri.fsPath);
      const actualRoots = folders.map((folder) =>
        pathToFileURL(realpathSync(folder.uri.fsPath)).toString(),
      );
      return isAllowed(pathToFileURL(actual).toString(), actualRoots, patterns, "existing")
        ? actual
        : undefined;
    } catch {
      return undefined;
    }
  };
  const allowed = (uri: VSCode.Uri) => approvedPath(uri) !== undefined;
  function approvedUriPath(value: string): string | undefined {
    try {
      return approvedPath(v.Uri.parse(value));
    } catch {
      return undefined;
    }
  }
  const matchesApprovedPath = (value: string, approved: string | undefined) =>
    approved !== undefined && approvedUriPath(value) === approved;

  async function gitEligible(value: string): Promise<string | undefined> {
    try {
      const uri = v.Uri.parse(value);
      const actual = approvedPath(uri);
      if (!actual) return undefined;
      const actualUri = pathToFileURL(actual).toString();
      const actualRoots = workspaceFolders().map((folder) =>
        pathToFileURL(realpathSync(folder.uri.fsPath)).toString(),
      );
      const patterns = exclusions();
      const lexicalSensitive = !isAllowed(value, roots(), patterns, "unavailable");
      const canonicalSensitive = !isAllowed(actualUri, actualRoots, patterns, "unavailable");
      const lexicalState = await getGitContextState(
        value,
        lexicalSensitive || (value === actualUri && canonicalSensitive),
      );
      const canonicalState =
        value === actualUri
          ? lexicalState
          : await getGitContextState(actualUri, canonicalSensitive);
      return approvedPath(uri) === actual &&
        isAllowed(value, roots(), exclusions(), lexicalState) &&
        isAllowed(actualUri, actualRoots, exclusions(), canonicalState)
        ? actual
        : undefined;
    } catch {
      return undefined;
    }
  }
  type PathChecks = Map<string, Promise<string | undefined>>;
  function checkPathCached(value: string, checks: PathChecks): Promise<string | undefined> {
    let pending = checks.get(value);
    if (!pending) {
      pending = gitEligible(value);
      checks.set(value, pending);
    }
    return pending;
  }
  async function checkPaths(
    values: readonly string[],
    current: () => boolean,
    checks: PathChecks,
  ): Promise<(string | undefined)[]> {
    const results: (string | undefined)[] = [];
    for (let index = 0; index < values.length; index += 8) {
      if (!current()) break;
      results.push(
        ...(await Promise.all(
          values.slice(index, index + 8).map((value) => checkPathCached(value, checks)),
        )),
      );
    }
    return results;
  }
  let recentRevision = 0;
  let recentWrites = Promise.resolve();
  function saveRecent(
    value: string[],
    current: () => boolean = () => true,
    checks = new Map<string, Promise<string | undefined>>(),
  ) {
    recent = [...new Set(value)].filter((item) => approvedUriPath(item) !== undefined).slice(0, 50);
    const revision = ++recentRevision;
    const candidates = [...recent];
    const valid = () => !disposed && revision === recentRevision && current();
    void checkPaths(candidates, valid, checks).then((approved) => {
      if (!valid()) return;
      const safe = candidates.filter((value, index) => matchesApprovedPath(value, approved[index]));
      recentWrites = recentWrites
        .then(async () => {
          if (!valid()) return;
          await context.workspaceState.update(recentKey, safe);
        })
        .catch(() => {});
    });
  }
  function remember(uri: VSCode.Uri) {
    if (!allowed(uri)) return;
    const id = uri.toString();
    saveRecent([id, ...recent.filter((item) => item !== id)]);
  }
  function loadRecent(value: string, stamps: ClosedStamp[], expectedPath: string | undefined) {
    try {
      const uri = v.Uri.parse(value);
      const path = approvedPath(uri);
      if (
        !path ||
        path !== expectedPath ||
        typeof constants.O_NONBLOCK !== "number" ||
        typeof constants.O_NOFOLLOW !== "number"
      )
        return undefined;
      const preOpen = statSync(path, { bigint: true });
      if (!preOpen.isFile() || preOpen.size > 1_000_000n) return undefined;
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = fstatSync(fd, { bigint: true });
        if (
          !before.isFile() ||
          before.size > 1_000_000n ||
          before.dev !== preOpen.dev ||
          before.ino !== preOpen.ino ||
          before.size !== preOpen.size ||
          before.mtimeNs !== preOpen.mtimeNs ||
          before.ctimeNs !== preOpen.ctimeNs
        )
          return undefined;
        const verified = statSync(path, { bigint: true });
        if (
          verified.dev !== before.dev ||
          verified.ino !== before.ino ||
          approvedPath(uri) !== path
        )
          return undefined;
        const bytes = Buffer.alloc(Number(before.size) + 1);
        let read = 0;
        while (read < bytes.length) {
          const count = readSync(fd, bytes, read, bytes.length - read, null);
          if (!count) break;
          read += count;
        }
        const after = fstatSync(fd, { bigint: true });
        const current = statSync(path, { bigint: true });
        if (
          BigInt(read) !== before.size ||
          after.size !== before.size ||
          after.mtimeNs !== before.mtimeNs ||
          after.ctimeNs !== before.ctimeNs ||
          current.dev !== before.dev ||
          current.ino !== before.ino ||
          approvedPath(uri) !== path
        )
          return undefined;
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, read));
        if (text.includes("\0")) return undefined;
        stamps.push({
          uri: value,
          path,
          dev: before.dev,
          ino: before.ino,
          size: before.size,
          mtimeNs: before.mtimeNs,
          ctimeNs: before.ctimeNs,
        });
        return { uri: value, text, languageId: "plaintext" };
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  }
  function pruneNativeReceipts() {
    for (const [token, evidence] of nativeReceipts) {
      try {
        if (!allowed(v.Uri.parse(evidence.uri))) nativeReceipts.delete(token);
      } catch {
        nativeReceipts.delete(token);
      }
    }
  }
  function revalidateContextPolicy() {
    historyRevision++;
    const candidates = new Set(history.getRecords().map((record) => record.fileId));
    for (const document of v.workspace.textDocuments) {
      if (isDiagnosticDocument(document.uri.scheme)) continue;
      const id = document.uri.toString();
      if (!allowed(document.uri)) {
        observedDocuments.delete(document);
        candidates.add(id);
      } else if (!observedDocuments.has(document)) {
        const text = document.getText();
        observedDocuments.set(document, { version: document.version, text });
        history.open(id, text);
      }
    }
    for (const id of candidates) {
      try {
        if (!allowed(v.Uri.parse(id))) history.purge(id);
      } catch {
        history.purge(id);
      }
    }
    pruneNativeReceipts();
    saveRecent(recent);
  }
  function freshClosed(stamps: readonly ClosedStamp[] | undefined): boolean {
    return (
      !stamps ||
      stamps.every((stamp) => {
        try {
          const uri = v.Uri.parse(stamp.uri);
          if (approvedPath(uri) !== stamp.path) return false;
          const current = statSync(stamp.path, { bigint: true });
          return (
            current.isFile() &&
            current.dev === stamp.dev &&
            current.ino === stamp.ino &&
            current.size === stamp.size &&
            current.mtimeNs === stamp.mtimeNs &&
            current.ctimeNs === stamp.ctimeNs
          );
        } catch {
          return false;
        }
      })
    );
  }
  let acceptance: ReturnType<typeof createAcceptanceController>;
  let transport: ReturnType<typeof createModelProvider> | undefined;
  const credentials = createVSCodeCredentialProvider(v.workspace, process.env, () => {
    if (disposed) return;
    credentialRevision++;
    withInvalidationCause("credentials-change", () => acceptance?.invalidate());
    if (transport) {
      transport.dispose();
      transport = newTransport();
    }
  });
  function newTransport() {
    return createModelProvider({
      getApiKey: () => credentials.acquire()?.apiKey,
      timeoutMs: numberSetting("requestTimeoutMs", 30000, 2_147_483_647) || 30000,
    });
  }
  const status = v.window.createStatusBarItem(v.StatusBarAlignment.Right);
  subscriptions.push(status);
  function snapshot(): EditorSnapshot | undefined {
    const editor = v.window.activeTextEditor;
    if (!editor || isDiagnosticDocument(editor.document.uri.scheme)) return undefined;
    let id = editorIds.get(editor);
    if (!id) {
      id = ++nextEditor;
      editorIds.set(editor, id);
    }
    const document = editor.document,
      selection = editor.selection,
      text = document.getText();
    return Object.freeze({
      workspace: v.workspace.getWorkspaceFolder(document.uri)?.uri.toString(),
      uri: document.uri.toString(),
      editor: id,
      version: document.version,
      text,
      languageId: document.languageId,
      cursor: document.offsetAt(selection.active),
      selection: Object.freeze({
        start: document.offsetAt(selection.start),
        end: document.offsetAt(selection.end),
      }),
      configurationRevision: revision,
      credentialRevision,
      enabled: config().get("enabled", true) && !!credentials.acquire(),
      focused: v.window.state.focused,
      snoozed: (context.workspaceState.get<number>("openaiNextEdit.snoozeUntil") ?? 0) > Date.now(),
      excluded: !allowed(document.uri),
      readOnly: v.workspace.fs.isWritableFileSystem(document.uri.scheme) !== true,
      supported: document.uri.scheme === "file",
      multilineSelection:
        editor.selections.length !== 1 || selection.start.line !== selection.end.line,
      snippetActive: false,
      tooLarge: text.length > 1_000_000,
      recentBulkEdit: Date.now() < bulkUntil,
    });
  }
  async function recognizeMissingImport(
    s: ForegroundSnapshot,
    edit: ForegroundEdit,
    signal: AbortSignal,
  ): Promise<ForegroundEdit> {
    const document = v.window.activeTextEditor?.document;
    if (
      edit.postApplyCursor !== undefined ||
      !document ||
      signal.aborted ||
      !isSameForegroundSnapshot(s, snapshot())
    )
      return edit;
    const cursor = await missingImportCursor(v, document, s, edit, signal);
    if (cursor === undefined || signal.aborted || !isSameForegroundSnapshot(s, snapshot()))
      return edit;
    return { ...edit, postApplyCursor: cursor };
  }
  for (const document of v.workspace.textDocuments) {
    if (!isDiagnosticDocument(document.uri.scheme) && allowed(document.uri)) {
      const text = document.getText();
      observedDocuments.set(document, { version: document.version, text });
      history.open(document.uri.toString(), text);
    }
  }
  transport = newTransport();
  const providerFor = (
    diagnostic: DiagnosticScope,
  ): Pick<ReturnType<typeof createModelProvider>, "request"> => ({
    request: async (request, signal, _observer, onTextDelta) => {
      const credential = credentials.acquire();
      if (!credential) return { status: "authentication" };
      const result = await transport!.request(
        request,
        signal,
        (observation) => {
          if (observation.dispatchAttempts > 0) {
            const recorded =
              observation.dispatchedAtMs !== undefined &&
              diagnostic.recordAt("request-start", observation.dispatchedAtMs, {
                requestCount: observation.dispatchAttempts,
              });
            if (!recorded)
              diagnostic.record("validation", { requestCount: observation.dispatchAttempts });
            const { errorCode, httpStatus, requestId } = observation;
            if (
              observation.status === "api_error" ||
              errorCode !== undefined ||
              httpStatus !== undefined ||
              requestId !== undefined
            ) {
              const fields = [`providerStatus=${observation.status}`];
              fields.push(`request=${diagnostic.requestId}`);
              if (httpStatus !== undefined) fields.push(`httpStatus=${httpStatus}`);
              if (errorCode !== undefined) fields.push(`errorCode=${logIdentifier(errorCode)}`);
              if (requestId !== undefined) fields.push(`requestId=${logIdentifier(requestId)}`);
              logs.appendLine(`API error ${fields.join(" ")}`);
            }
            if (observation.status === "completed") {
              diagnostic.record("response-usable", observation.usage);
            } else if (observation.usage) {
              diagnostic.record("validation", {
                reason: providerReason(observation.status),
                ...observation.usage,
              });
            }
          }
        },
        onTextDelta,
      );
      if (result.status === "authentication")
        credentials.reportAuthenticationFailure(credential.revision);
      return result;
    },
  });
  const contextChecks = new WeakMap<OutboundContext, PathChecks>();
  const snapshotChecks = new WeakMap<ForegroundSnapshot, PathChecks>();
  const historyRevisions = new WeakMap<readonly HistoryRecord[], number>();
  async function boundedHistory(checks: PathChecks = new Map()): Promise<readonly HistoryRecord[]> {
    const capturedRevision = historyRevision;
    const count = numberSetting("historyRecords", 15, 1000);
    const budget = numberSetting("historyCharacters", 12000, 1_000_000);
    const candidates = history.getRecords();
    const files = [...new Set(candidates.map((record) => record.fileId))];
    const eligibility = await checkPaths(files, () => historyRevision === capturedRevision, checks);
    const approved = new Set(
      files.filter((file, index) => matchesApprovedPath(file, eligibility[index])),
    );
    const records = candidates.filter((record) => approved.has(record.fileId));
    let remaining = budget;
    const selected: HistoryRecord[] = [];
    for (const record of records.slice(-count).reverse()) {
      const size = record.changes.reduce(
        (sum, change) => sum + change.removedText.length + change.insertedText.length,
        0,
      );
      if (size > remaining) break;
      remaining -= size;
      selected.unshift(record);
    }
    const result = count === 0 ? [] : selected;
    historyRevisions.set(result, capturedRevision);
    return result;
  }
  type Sequence = {
    controller: AbortController;
    diagnostic: DiagnosticScope | undefined;
    origin: ForegroundSnapshot;
    steps: { before: string; edit: NextEdit }[];
    accepted: number;
    completed: boolean;
    publishing: boolean;
    firstPresented: boolean;
    firstDelivered: boolean;
    predecessor?: ForegroundSnapshot;
    resolveFirst?: (value: ForegroundEdit | undefined) => void;
    stamps: readonly ClosedStamp[] | undefined;
  };
  let sequence: Sequence | undefined;
  function discardSequence(owner?: Sequence) {
    if (owner && sequence !== owner) return;
    const previous = sequence;
    sequence = undefined;
    previous?.controller.abort();
    previous?.resolveFirst?.(undefined);
    if (previous && previous.accepted > 0 && !previous.completed) {
      // The foreground scope can already be detached while later steps stream.
      recordInvalidation(previous.diagnostic, "cancelled");
    }
  }
  function invalidateSequence(owner: Sequence) {
    if (sequence === owner) invalidateFor("next-edit-error");
  }
  function discardOwnedSequence(owner: Sequence | undefined) {
    if (owner) discardSequence(owner);
  }
  function publishSequenceStep(owner: Sequence) {
    if (sequence !== owner || owner.accepted === 0 || current || owner.publishing) return;
    if (!freshClosed(owner.stamps)) {
      discardSequence();
      return;
    }
    const step = owner.steps[owner.accepted];
    if (!step) {
      if (owner.completed) {
        sequence = undefined;
        const accepted = owner.predecessor!;
        const epoch = invalidationEpoch;
        setTimeout(() => {
          if (
            epoch === invalidationEpoch &&
            !sequence &&
            isSameForegroundSnapshot(accepted, snapshot())
          )
            void anticipation.speculate();
        }, 0);
      }
      return;
    }
    const live = snapshot();
    if (
      !live ||
      !isSameForegroundSnapshot(owner.predecessor!, live) ||
      live.uri !== step.edit.uri ||
      live.version !== step.edit.version ||
      live.text !== step.before
    ) {
      discardSequence();
      return;
    }
    owner.publishing = true;
    void recognizeMissingImport(live, step.edit, owner.controller.signal)
      .then((edit) => {
        owner.publishing = false;
        if (sequence !== owner) return;
        const change = minimalChange(edit.start, live.text.slice(edit.start, edit.end), edit.text);
        const changed = {
          start: change.start,
          end: change.start + change.removedText.length,
          text: change.insertedText,
        };
        if (
          !isSameForegroundSnapshot(live, snapshot()) ||
          !freshClosed(owner.stamps) ||
          !acceptance.allowsAutomatic(changed, live) ||
          !publishCandidate(live, edit, undefined, owner.stamps)
        )
          discardSequence();
      })
      .catch(() => {
        discardSequence(owner);
      });
  }
  let foregroundRequests = 0;
  let speculativeOrigin:
    | { key: string; scope: DiagnosticScope; state: { continuation: boolean; cursorEdit: boolean } }
    | undefined;
  let takingSpeculation = false;
  let abortedSpeculation: DiagnosticScope | undefined;
  type Prepared = {
    context: OutboundContext;
    records: readonly HistoryRecord[];
    route: "continuation" | "next-edit";
  };
  let collectionRevision = 0;
  const contextWindowOptions = () => ({
    before: numberSetting("contextBefore", defaultActivePrefixCodeUnits, 1_000_000),
    after: numberSetting("contextAfter", defaultActiveSuffixCodeUnits, 1_000_000),
  });
  const readDocumentDiagnostics = (document: VSCode.TextDocument) =>
    v.languages.getDiagnostics(document.uri).map((diagnostic) => ({
      message: ["Error", "Warning", "Information", "Hint"][diagnostic.severity] ?? "Diagnostic",
      start: document.offsetAt(diagnostic.range.start),
      end: document.offsetAt(diagnostic.range.end),
      severity: diagnostic.severity,
    }));
  async function collect(
    s: ForegroundSnapshot,
    signal?: AbortSignal,
    origin: ForegroundSnapshot = s,
  ): Promise<OutboundContext | undefined> {
    const collection = ++collectionRevision;
    const epoch = invalidationEpoch;
    const isCurrent = () => {
      const live = snapshot();
      return (
        !disposed &&
        !signal?.aborted &&
        collection === collectionRevision &&
        epoch === invalidationEpoch &&
        isSameForegroundSnapshot(origin, live)
      );
    };
    const stamps: ClosedStamp[] = [];
    const checks: PathChecks = new Map();
    const approvedPaths = new Map<string, string>();
    let attempts = 0;
    const result = await collectContext(
      {
        getActive: () => ({
          uri: s.uri,
          text: s.text,
          languageId: s.languageId,
          cursor: s.cursor,
          selection: s.selection,
        }),
        getOpenDocuments: () =>
          v.workspace.textDocuments
            .filter((d) => allowed(d.uri))
            .map((d) => {
              const documentUri = d.uri.toString();
              const version = d.version;
              return {
                uri: documentUri,
                read: (identityUri, range) => {
                  const expectedPath = approvedPaths.get(identityUri);
                  const current = v.workspace.textDocuments.find(
                    (candidate) => candidate.uri.toString() === documentUri,
                  );
                  if (
                    !matchesApprovedPath(documentUri, expectedPath) ||
                    current !== d ||
                    current.version !== version
                  )
                    return undefined;
                  return current.getText(
                    new v.Range(current.positionAt(range.start), current.positionAt(range.end)),
                  );
                },
              };
            }),
        getRoots: () => (isCurrent() ? roots() : []),
        getExclusions: exclusions,
        getGitContextState: async (value) => {
          const actual = await checkPathCached(value, checks);
          if (!actual || !isCurrent()) return "ignored";
          approvedPaths.set(value, actual);
          return "existing";
        },
        getRecent: () => recent,
        getDocument: (value) => {
          if (attempts >= 5) return DEFERRED_DOCUMENT;
          attempts++;
          return loadRecent(value, stamps, approvedPaths.get(value));
        },
        setRecent: (value) => saveRecent(value, isCurrent, checks),
        getDiagnostics: (uri) => {
          const document = v.workspace.textDocuments.find((d) => d.uri.toString() === uri);
          if (!document || !allowed(document.uri)) return [];
          return readDocumentDiagnostics(document);
        },
      },
      {
        ...contextWindowOptions(),
        related: numberSetting("relatedContext", 5, 5),
      },
    );
    if (
      result &&
      isCurrent() &&
      [...approvedPaths].every(([value, actual]) => matchesApprovedPath(value, actual))
    ) {
      contextStamps.set(result, Object.freeze(stamps.map((stamp) => Object.freeze(stamp))));
      contextChecks.set(result, checks);
      snapshotChecks.set(s, checks);
      return result;
    }
    return undefined;
  }
  function isBlankInsertionLine(s: ForegroundSnapshot): boolean {
    if (s.selection.start !== s.cursor || s.selection.end !== s.cursor) return false;
    const lineStart = s.text.lastIndexOf("\n", s.cursor - 1) + 1;
    const lineEnd = s.text.indexOf("\n", s.cursor);
    return (
      /\S/.test(s.text.slice(0, lineStart)) &&
      !/\S/.test(s.text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd))
    );
  }
  function prepare(
    s: ForegroundSnapshot,
    outbound: OutboundContext,
    records: readonly HistoryRecord[],
    kind: TriggerKind = "automatic",
    insertedSpan?: TextRange,
  ): Prepared {
    return {
      context: outbound,
      records,
      route: chooseIntent({
        fileId: s.uri,
        text: s.text,
        selection: {
          anchor: s.cursor === s.selection.start ? s.selection.end : s.selection.start,
          active: s.cursor,
        },
        history: records,
        automatic: kind === "automatic",
        insertedSpan,
      }),
    };
  }
  function editRequest(s: ForegroundSnapshot, request: Prepared) {
    return {
      snapshot: {
        uri: s.uri,
        text: s.text,
        cursor: s.cursor,
        selection: s.selection,
        version: s.version,
      },
      context: request.context,
      history: request.records,
    };
  }
  const shortlistEnabled = () => config().get("intelliSenseShortlist", true);
  async function requestInsertion(
    s: ForegroundSnapshot,
    outbound: OutboundContext,
    diagnostic: DiagnosticScope,
    signal: AbortSignal,
    position: "live" | "predicted" = "live",
  ): Promise<{ edit?: ForegroundEdit; reason: DiagnosticReason; failed: boolean }> {
    const document = v.window.activeTextEditor?.document;
    const invalidated = (): { reason: DiagnosticReason; failed: false } => ({
      reason: signal.aborted ? "cancelled" : "stale",
      failed: false,
    });
    if (!document) return invalidated();
    const current = () =>
      !signal.aborted &&
      document === v.window.activeTextEditor?.document &&
      (position === "predicted" || isSameForegroundSnapshot(s, snapshot())) &&
      freshClosed(contextStamps.get(outbound));
    if (!current()) return invalidated();
    const eol =
      document.eol === v.EndOfLine.CRLF
        ? "\r\n"
        : document.eol === v.EndOfLine.LF
          ? "\n"
          : undefined;
    const input = { ...outbound, languageId: s.languageId, eol } as const;
    let allowedPrefixes: readonly string[] | undefined;
    if (position === "live" && shortlistEnabled()) {
      const nearbyPrefix = outbound.active.text.slice(0, s.cursor - outbound.active.start);
      const candidates = (await lookupIntelliSense(v.commands, document, s.cursor, signal)).filter(
        ({ text, insertion }) =>
          nearbyPrefix.endsWith(text.slice(0, text.length - insertion.length)),
      );
      if (!current()) return invalidated();
      if (candidates.length) {
        const result = await requestShortlist(
          input,
          candidates,
          { getApiKey: () => credentials.acquire()?.apiKey },
          signal,
        );
        if (!current()) return invalidated();
        const admission = result.prefixes.length ? "success" : "no-edit";
        diagnostic.record("intellisense-shortlist", {
          requestCount: 1,
          reason: result.status === "completed" ? admission : providerReason(result.status),
        });
        allowedPrefixes = result.prefixes;
        if (!current()) return invalidated();
      }
    }
    const result = await requestCompletionResult(
      { ...input, allowedPrefixes, documentLength: s.text.length },
      providerFor(diagnostic),
      signal,
    );
    if (result.status === "edit")
      return {
        edit: { start: result.edit.offset, end: result.edit.offset, text: result.edit.text },
        reason: "no-edit",
        failed: false,
      };
    return describeNonEdit(result, signal);
  }
  function describeNonEdit(
    result: Exclude<CompletionResult, { status: "edit" }>,
    signal: AbortSignal,
  ): { reason: DiagnosticReason; failed: boolean } {
    if (result.status === "provider_failure") {
      const failed = result.providerStatus !== "cancelled";
      if (failed) logs.appendLine(`Request failed: ${result.providerStatus}`);
      return { reason: providerReason(result.providerStatus), failed };
    }
    return {
      reason:
        result.status === "invalid"
          ? "invalid-response"
          : result.status === "suppressed"
            ? signal.aborted
              ? "cancelled"
              : "suppressed"
            : "no-edit",
      failed: false,
    };
  }
  function requestKey(s: ForegroundSnapshot, request: Prepared): string {
    const hash = createHash("sha256");
    const add = (value: string) => {
      hash.update(`${value.length}:`);
      for (let offset = 0; offset < value.length; offset += 16_384)
        hash.update(Buffer.from(value.slice(offset, offset + 16_384), "utf16le"));
    };
    add(
      JSON.stringify([
        modelForRoute(request.route),
        "fast",
        "none",
        s.configurationRevision,
        s.credentialRevision,
        request.context,
        request.route,
        historyRevisions.get(request.records),
        request.records.length,
      ]),
    );
    for (const record of request.records) {
      add(record.fileId);
      add(record.kind);
      add(JSON.stringify(record.changes));
    }
    return hash.digest("hex");
  }
  const anticipation = createAnticipationCoordinator<{
    prepared: Prepared;
    diagnostic: DiagnosticScope;
    state: { settledWithoutCandidate: boolean; continuation: boolean; cursorEdit: boolean };
  }>({
    snapshot,
    foregroundBusy: () => foregroundRequests > 0,
    eligible: (s) => !s.excluded && s.enabled && !s.snoozed && s.supported && !s.multilineSelection,
    prepare: async (s, signal) => {
      const origin = snapshot();
      if (!origin) return undefined;
      const outbound = await collect(s, signal, origin);
      if (!outbound || signal.aborted) return undefined;
      const records = await boundedHistory(contextChecks.get(outbound));
      if (signal.aborted || historyRevisions.get(records) !== historyRevision) return undefined;
      const prepared = prepare(s, outbound, records);
      // A predicted insertion position has no current VS Code CompletionList.
      if (!dependencies.request && shortlistEnabled() && prepared.route === "continuation")
        return undefined;
      const diagnostic = beginScope("speculative");
      const state = { settledWithoutCandidate: false, continuation: false, cursorEdit: false };
      const key = requestKey(s, prepared);
      speculativeOrigin = { key, scope: diagnostic, state };
      signal.addEventListener(
        "abort",
        () => {
          if (!state.settledWithoutCandidate) {
            if (takingSpeculation) abortedSpeculation = diagnostic;
            else
              recordInvalidation(
                diagnostic,
                "cancelled",
                invalidationCause ?? "speculation-cancelled",
              );
          }
          // The coordinator detaches and aborts this entry synchronously before
          // another speculation can start; new speculation is queued in a microtask.
          speculativeOrigin = undefined;
        },
        { once: true },
      );
      diagnostic.record("eligibility", { reason: "eligible" });
      diagnostic.record("routing", { route: prepared.route });
      diagnostic.record("anticipation");
      return { key, request: { prepared, diagnostic, state } };
    },
    request: async ({ prepared: request, diagnostic, state }, s, signal) => {
      let edit: ForegroundEdit | undefined;
      let reason: DiagnosticReason = "no-edit";
      try {
        if (dependencies.request) {
          edit = await dependencies.request(
            Object.freeze({
              ...s,
              workspace: v.workspace.getWorkspaceFolder(v.Uri.parse(s.uri))?.uri.toString(),
            }),
            signal,
          );
        } else if (request.route === "continuation") {
          const result = await requestInsertion(
            s,
            request.context,
            diagnostic,
            signal,
            "predicted",
          );
          edit = result.edit;
          reason = result.reason;
          state.continuation = !!edit;
        } else {
          const cursor =
            s.selection.start === s.selection.end &&
            !request.records.some(
              (record) => record.fileId === s.uri && record.afterText === s.text,
            );
          const result = cursor
            ? await generateCursorEdit(
                editRequest(s, request),
                s.languageId,
                providerFor(diagnostic),
                signal,
              )
            : await generateNextEdit(editRequest(s, request), providerFor(diagnostic), signal);
          if (
            result.status === "suppressed" &&
            result.reason === "destructive" &&
            !shortlistEnabled() &&
            !signal.aborted &&
            freshClosed(contextStamps.get(request.context)) &&
            s.selection.start === s.selection.end
          ) {
            const fallback = await requestInsertion(
              s,
              request.context,
              diagnostic,
              signal,
              "predicted",
            );
            edit = fallback.edit;
            reason = fallback.reason;
            if (edit) {
              state.continuation = true;
              state.cursorEdit = cursor;
            }
          } else if (result.status === "edit") {
            if (cursor) {
              edit = minimizeCursorEdit(result.edit);
              state.cursorEdit = true;
              state.continuation = edit.start === s.cursor && edit.end === s.cursor;
            } else edit = await recognizeMissingImport(s, result.edit, signal);
          } else if (result.status === "suppressed") reason = "suppressed";
          else if (result.status === "invalid") reason = "invalid-response";
          else if (result.status === "provider_failure")
            reason = providerReason(result.providerStatus);
        }
        if (signal.aborted) return undefined;
        if (edit && !freshClosed(contextStamps.get(request.context))) {
          edit = undefined;
          reason = "stale";
        }
        if (
          edit &&
          (!Number.isSafeInteger(edit.start) ||
            !Number.isSafeInteger(edit.end) ||
            edit.start < 0 ||
            edit.start > edit.end ||
            edit.end > s.text.length ||
            typeof edit.text !== "string")
        ) {
          edit = undefined;
          reason = "invalid-response";
        }
        state.settledWithoutCandidate = !edit;
        diagnostic.record("validation", { reason: edit ? "success" : reason });
        return edit;
      } catch {
        if (!signal.aborted) {
          state.settledWithoutCandidate = true;
          diagnostic.record("validation", { reason: "transport-error" });
        }
        return undefined;
      }
    },
  });
  function takeSpeculative(
    s: ForegroundSnapshot,
    prepared: Prepared,
  ):
    | { edit: ForegroundEdit; origin: number; continuation: boolean; cursorEdit: boolean }
    | undefined {
    const origin = speculativeOrigin;
    if (!origin) return undefined;
    const key = requestKey(s, prepared);
    takingSpeculation = true;
    let edit: ForegroundEdit | undefined;
    try {
      edit = anticipation.take(s, key);
    } finally {
      takingSpeculation = false;
    }
    if (!edit && abortedSpeculation)
      recordInvalidation(abortedSpeculation, "cancelled", "speculation-cancelled");
    abortedSpeculation = undefined;
    return edit && origin?.key === key
      ? {
          edit,
          origin: origin.scope.requestId,
          continuation: origin.state.continuation,
          cursorEdit: origin.state.cursorEdit,
        }
      : undefined;
  }
  let preview: ReturnType<typeof createVSCodeEditPreview>;
  let controls: ReturnType<typeof createSuggestionControls<VSCode.TextEditor>>;
  const inline = registerInlinePresentation<VSCode.Position, VSCode.Range, VSCode.TextDocument>({
    activeEditor: () => {
      const editor = v.window.activeTextEditor;
      const s = snapshot();
      return editor && s ? { document: editor.document, id: s.editor } : undefined;
    },
    register: (callback) =>
      v.languages.registerInlineCompletionItemProvider({ scheme: "file" }, {
        provideInlineCompletionItems(document, position, context, token) {
          if (!freshClosed(previewStamps)) {
            invalidateFor("context-stale");
            return [];
          }
          const selected = context.selectedCompletionInfo && {
            range: {
              start: document.offsetAt(context.selectedCompletionInfo.range.start),
              end: document.offsetAt(context.selectedCompletionInfo.range.end),
            },
            text: context.selectedCompletionInfo.text,
          };
          const items = callback(document, position, token, selected);
          const item = items[0];
          const publish = () => {
            if (item) {
              nativeItem = item;
              nativeItems.set(item, presentationGeneration);
              if (inlineBlockedByWidget) {
                inlineBlockedByWidget = false;
                void v.commands.executeCommand("setContext", ACCEPTANCE_CONTEXT, true);
              }
            }
            return items;
          };
          return publish();
        },
        handleDidShowCompletionItem(item: object) {
          if (
            item === nativeItem &&
            nativeItems.get(item) === presentationGeneration &&
            current &&
            previewScope &&
            displayedGeneration !== presentationGeneration
          ) {
            displayedGeneration = presentationGeneration;
            previewScope.record("displayed");
          }
        },
        handleEndOfLifetime(item: object, reason: { kind: number }) {
          if (
            nativeItems.get(item) === presentationGeneration &&
            (reason.kind === 1 ||
              (reason.kind === 2 &&
                "userTypingDisagreed" in reason &&
                reason.userTypingDisagreed === true))
          ) {
            nativeItem = undefined;
            withInvalidationCause(
              reason.kind === 1 ? "suggestion-dismissed" : "document-change",
              acceptance.dismiss,
            );
          }
        },
      } as VSCode.InlineCompletionItemProvider),
    onSelectedCompletionConflict: () => {
      if (inlineBlockedByWidget) return;
      // Keep the candidate for VS Code to ask for again when its selection
      // changes, but retire the previously advertised edit and its callbacks.
      inlineBlockedByWidget = true;
      presentationGeneration++;
      nativeCandidate = undefined;
      nativeToken = undefined;
      nativeItem = undefined;
      void v.commands.executeCommand("setContext", ACCEPTANCE_CONTEXT, false);
    },
    nativeCommit: {
      command: "openaiNextEdit.acknowledgeInline",
      prepare: (candidate) => (isCurrent) => {
        if (!isCurrent()) return undefined;
        if (
          nativeToken &&
          nativeCandidate &&
          nativeCandidate.snapshot === candidate.snapshot &&
          nativeCandidate.edit.start === candidate.edit.start &&
          nativeCandidate.edit.end === candidate.edit.end &&
          nativeCandidate.edit.text === candidate.edit.text &&
          nativeCandidate.edit.postApplyCursor === candidate.edit.postApplyCursor
        )
          return nativeToken;
        const token = acceptance.observePreview(candidate.edit, candidate.snapshot, isCurrent);
        nativeCandidate = token ? candidate : undefined;
        nativeToken = token;
        return token;
      },
    },
    range: (start, end) => new v.Range(start, end),
    show: () => {
      void v.commands.executeCommand("editor.action.inlineSuggest.trigger");
    },
    hide: () => {
      void v.commands.executeCommand("editor.action.inlineSuggest.hide");
    },
  });
  const coordinator = createForegroundCoordinator<
    OutboundContext,
    readonly HistoryRecord[],
    {
      context: OutboundContext;
      records: readonly HistoryRecord[];
      kind: TriggerKind;
      route: "continuation" | "next-edit";
      diagnostic: DiagnosticScope;
    }
  >({
    snapshot,
    typing: {
      allows: (intent) => !dependencies.request && intent.route === "continuation",
      retry: () => scheduleAutomatic(0),
      expired: () => {
        const live = snapshot();
        const arrival = isForegroundEligible(live)
          ? settleUnreportedInsertion(live, navigationExpected)
          : undefined;
        if (arrival) {
          scheduleAutomatic(0, arrival);
          return;
        }
        documentSelectionPending = navigationExpected;
        navigationExpected = undefined;
      },
      current: (original) => freshClosed(attemptStamps.get(original)),
      transfer: (original, next) => {
        const scope = attemptScopes.get(original)!;
        scope.record("reuse", { reason: "reused" });
        attemptScopes.set(next, scope);
        attemptStamps.set(next, attemptStamps.get(original)!);
        continuationAttempts.add(next);
        remainderAttempts.add(next);
      },
    },
    get contextExitDelay() {
      if (!config().get("retriggerOnContextExit", false)) return "off";
      return config().get<number>("contextExitDelayMs", 1500);
    },
    contextExitTrigger: () => {
      void trigger("automatic");
    },
    context: async (s, signal) => {
      const attempt = pendingTrigger?.scope;
      if (!attempt) return undefined;
      attemptScopes.set(s, attempt);
      signal.addEventListener(
        "abort",
        () => {
          if (!acknowledgingNative) recordInvalidation(attempt, "cancelled");
        },
        { once: true },
      );
      const result = await collect(s, signal);
      const live = snapshot();
      if (result && isSameForegroundSnapshot(s, live) && !signal.aborted)
        diagnosticProjection = JSON.stringify(result.diagnostics);
      // collect records stamps for every context it returns.
      if (result) attemptStamps.set(s, contextStamps.get(result)!);
      return result;
    },
    history: async (s) => boundedHistory(snapshotChecks.get(s)),
    intent: async (outbound, records, s, kind) => {
      if (historyRevisions.get(records) !== historyRevision) return undefined;
      const route = prepare(s, outbound, records, kind, pendingTrigger?.insertedSpan).route;
      const diagnostic = attemptScopes.get(s)!;
      diagnostic.record("routing", { route });
      return { context: outbound, records, kind, diagnostic, route };
    },
    request: async (intent, s, signal) => {
      const candidate = takeSpeculative(s, {
        context: intent.context,
        records: intent.records,
        route: intent.route,
      });
      const speculative = intent.kind === "manual" && candidate?.cursorEdit ? undefined : candidate;
      const usableSpeculation =
        speculative &&
        (intent.kind === "manual" || acceptance.allowsAutomatic(speculative.edit, s));
      if (usableSpeculation && intent.diagnostic)
        scopeMetadata.get(intent.diagnostic)!.relatedRequestId = speculative.origin;
      intent.diagnostic?.record("anticipation", {
        reason: usableSpeculation ? "reused" : speculative ? "suppressed" : "cache-miss",
      });
      if (signal.aborted) return undefined;
      if (speculative && !usableSpeculation) return undefined;
      if (usableSpeculation) {
        let edit: ForegroundEdit | undefined;
        if (freshClosed(contextStamps.get(intent.context))) {
          if (speculative.continuation) continuationAttempts.add(s);
          if (speculative.cursorEdit) cursorEditAttempts.add(s);
          edit =
            !speculative.continuation && !dependencies.request
              ? await recognizeMissingImport(s, speculative.edit, signal)
              : speculative.edit;
        }
        if (edit && freshClosed(contextStamps.get(intent.context))) return edit;
        recordInvalidation(intent.diagnostic, "stale");
        return undefined;
      }
      const token = controls.requestStarted();
      foregroundRequests++;
      anticipation.foregroundStarted();
      let failed = false;
      let requestSequence: Sequence | undefined;
      try {
        let edit: ForegroundEdit | undefined;
        let reason: DiagnosticReason = "no-edit";
        const insertAtCursor = async () => {
          const fallback = await requestInsertion(s, intent.context, intent.diagnostic, signal);
          reason = fallback.reason;
          failed = fallback.failed;
          if (fallback.edit) continuationAttempts.add(s);
          return fallback.edit;
        };
        if (dependencies.request)
          edit = await dependencies.request(
            Object.freeze({
              ...s,
              workspace: v.workspace.getWorkspaceFolder(v.Uri.parse(s.uri))?.uri.toString(),
            }),
            signal,
          );
        else if (intent.route === "continuation") {
          edit = await insertAtCursor();
        } else if (
          intent.kind !== "manual" &&
          s.selection.start === s.selection.end &&
          !intent.records.some((record) => record.fileId === s.uri && record.afterText === s.text)
        ) {
          const result = await generateCursorEdit(
            editRequest(s, intent),
            s.languageId,
            providerFor(intent.diagnostic),
            signal,
          );
          if (
            result.status === "suppressed" &&
            result.reason === "destructive" &&
            !signal.aborted &&
            freshClosed(contextStamps.get(intent.context)) &&
            isSameForegroundSnapshot(s, snapshot()) &&
            s.selection.start === s.selection.end
          ) {
            edit = await insertAtCursor();
          } else if (result.status === "edit") {
            edit = minimizeCursorEdit(result.edit);
            cursorEditAttempts.add(s);
            if (edit.start === s.cursor && edit.end === s.cursor) continuationAttempts.add(s);
            else edit = await recognizeMissingImport(s, edit, signal);
          } else ({ reason, failed } = describeNonEdit(result, signal));
        } else {
          const attempt = pendingTrigger;
          if (!attempt || signal.aborted || !isSameForegroundSnapshot(attempt.snapshot, s))
            return undefined;
          discardSequence();
          const owner: Sequence = {
            controller: new AbortController(),
            diagnostic: intent.diagnostic,
            origin: s,
            steps: [],
            accepted: 0,
            completed: false,
            publishing: false,
            firstPresented: false,
            firstDelivered: false,
            stamps: contextStamps.get(intent.context),
          };
          sequence = owner;
          requestSequence = owner;
          attempt.sequence = owner;
          let resolveFirst!: (value: ForegroundEdit | undefined) => void;
          const first = new Promise<ForegroundEdit | undefined>((resolve) => {
            resolveFirst = resolve;
          });
          owner.resolveFirst = resolveFirst;
          const abort = () => {
            discardSequence(owner);
            resolveFirst(undefined);
          };
          signal.addEventListener("abort", abort, { once: true });
          let before = s.text;
          const canFallback = () =>
            sequence === owner &&
            !owner.steps.length &&
            !signal.aborted &&
            freshClosed(contextStamps.get(intent.context)) &&
            isSameForegroundSnapshot(s, snapshot()) &&
            s.selection.start === s.selection.end;
          const startFallback = () => {
            owner.resolveFirst = undefined;
            discardSequence(owner);
            void insertAtCursor().then(resolveFirst, () => resolveFirst(undefined));
          };
          foregroundRequests++;
          void generateNextEdits(
            editRequest(s, intent),
            providerFor(intent.diagnostic),
            (next) => {
              if (sequence !== owner) return;
              owner.steps.push({ before, edit: next });
              before = before.slice(0, next.start) + next.text + before.slice(next.end);
              if (owner.steps.length === 1) {
                void recognizeMissingImport(s, next, owner.controller.signal)
                  .then((recognized) => {
                    if (sequence === owner) {
                      owner.firstDelivered = true;
                      resolveFirst(recognized);
                    }
                  })
                  .catch(() => {
                    invalidateSequence(owner);
                    resolveFirst(undefined);
                  });
              } else if (owner.accepted > 0) queueMicrotask(() => publishSequenceStep(owner));
            },
            owner.controller.signal,
            (failure) => {
              if (sequence === owner) {
                if (
                  failure.status === "suppressed" &&
                  failure.reason === "destructive" &&
                  canFallback()
                ) {
                  startFallback();
                  return;
                }
                reason = failure.status === "suppressed" ? "suppressed" : "invalid-response";
                if (owner.firstDelivered) intent.diagnostic?.record("validation", { reason });
                invalidateFor("next-edit-error");
              }
            },
          )
            .then((result) => {
              if (sequence !== owner) return;
              owner.completed = true;
              if (
                result.status === "suppressed" &&
                result.reason === "destructive" &&
                canFallback()
              ) {
                startFallback();
                return;
              }
              if (result.status !== "completed") {
                if (result.status === "provider_failure") {
                  reason = providerReason(result.providerStatus);
                  failed = result.providerStatus !== "cancelled";
                  if (failed) logs.appendLine(`Request failed: ${result.providerStatus}`);
                } else if (result.status === "suppressed") reason = "suppressed";
                else if (result.status === "invalid") reason = "invalid-response";
                if (owner.firstDelivered) intent.diagnostic?.record("validation", { reason });
                resolveFirst(undefined);
                if (owner.steps.length) invalidateFor("next-edit-error");
                else discardSequence();
              }
            })
            .catch(() => {
              invalidateSequence(owner);
              resolveFirst(undefined);
            })
            .finally(() => {
              signal.removeEventListener("abort", abort);
              foregroundRequests--;
              if (sequence === owner && owner.completed && owner.accepted > 0)
                queueMicrotask(() => publishSequenceStep(owner));
            });
          edit = await first;
        }
        const result: SuggestionResult = edit ? { kind: "edit", edit } : { kind: "no-suggestion" };
        const allowed =
          result.kind === "edit" &&
          (intent.kind === "manual" || acceptance.allowsAutomatic(result.edit, s));
        if (!allowed) discardOwnedSequence(requestSequence);
        intent.diagnostic?.record("validation", {
          reason: result.kind === "edit" ? (allowed ? "success" : "suppressed") : reason,
        });
        if (result.kind === "edit" && allowed && !freshClosed(contextStamps.get(intent.context))) {
          discardOwnedSequence(requestSequence);
          recordInvalidation(intent.diagnostic, "stale");
          return undefined;
        }
        return result.kind === "edit" && allowed ? result.edit : undefined;
      } catch {
        failed = !signal.aborted;
        intent.diagnostic?.record("validation", {
          reason: signal.aborted ? "cancelled" : "transport-error",
        });
        if (failed) logs.appendLine("Request failed");
        return undefined;
      } finally {
        foregroundRequests--;
        controls.requestFinished(token, failed);
      }
    },
    validate: async (edit, s, origin, signal) => {
      if (!continuationAttempts.has(origin) && !cursorEditAttempts.has(origin)) return edit;
      continuationValidationPending = signal;
      try {
        const result = await compareReplacementDiagnostics({
          source: s.text,
          start: edit.start,
          end: edit.end,
          insertion: edit.text,
          languageId: s.languageId,
          signal,
        });
        return result.status === "introduced" ||
          signal.aborted ||
          !freshClosed(attemptStamps.get(origin))
          ? undefined
          : edit;
      } catch {
        return signal.aborted || !freshClosed(attemptStamps.get(origin)) ? undefined : edit;
      } finally {
        if (continuationValidationPending === signal) continuationValidationPending = undefined;
      }
    },
    present: (edit, s) => {
      const continuation = continuationAttempts.has(s) || publicationContinuation;
      const presentedScope = (attemptScopes.get(s) ?? publicationScope)!;
      const stamps = attemptStamps.get(s) ?? publicationStamps;
      const remainder = remainderAttempts.has(s) || publicationRemainder;
      // Foreground work has an attempt scope; precomputed publications and navigation
      // install a publication scope around the synchronous presentation.
      previewScope = presentedScope;
      previewStamps = stamps;
      previewContinuation = continuation;
      continuationValidated = continuation;
      continuationValidationPending = undefined;
      remainderContinuation = remainder;
      invalidatedScopes.delete(presentedScope);
      inlineBlockedByWidget = false;
      presentationGeneration++;
      const editor = v.window.activeTextEditor;
      const nativeEdit = edit.start !== s.cursor || edit.end !== s.cursor;
      const text = nativeEdit
        ? edit.text.replace(
            /\r\n|\r|\n/g,
            editor?.document.eol === v.EndOfLine.CRLF ? "\r\n" : "\n",
          )
        : edit.text;
      const normalizedEdit = { ...edit, text };
      if (nativeEdit && edit.postApplyCursor !== undefined && edit.postApplyCursor > edit.start) {
        const prefix = edit.text.slice(0, edit.postApplyCursor - edit.start);
        normalizedEdit.postApplyCursor =
          edit.start +
          prefix.replace(/\r\n|\r|\n/g, editor?.document.eol === v.EndOfLine.CRLF ? "\r\n" : "\n")
            .length +
          Math.max(0, edit.postApplyCursor - edit.start - edit.text.length);
      }
      const token = acceptance.observePreview(normalizedEdit, s);
      if (nativeEdit) {
        nativeCandidate = token ? { edit: normalizedEdit, snapshot: s } : undefined;
        nativeToken = token;
      }
      current = { edit, snapshot: s };
      const presented = current;
      void v.commands.executeCommand("setContext", ACCEPTANCE_CONTEXT, true);
      if (edit.start === s.cursor && edit.end === s.cursor) inline.present(edit, s);
      else preview.present(edit, s);
      if (
        sequence &&
        token &&
        isSameForegroundSnapshot(sequence.origin, s) &&
        current === presented
      )
        sequence.firstPresented = true;
      if (current === presented) previewScope?.record("provider-handoff");
    },
    clear: () => {
      presentationGeneration++;
      inlineBlockedByWidget = false;
      current = undefined;
      previewContinuation = false;
      continuationValidated = false;
      continuationValidationPending = undefined;
      remainderContinuation = false;
      const clearedScope = previewScope;
      previewScope = undefined;
      previewStamps = undefined;
      if (!acceptingCommand && !acknowledgingNative) recordInvalidation(clearedScope, "stale");
      nativeCandidate = undefined;
      nativeToken = undefined;
      nativeItem = undefined;
      inline.clear();
      preview.clear();
      void v.commands.executeCommand("setContext", ACCEPTANCE_CONTEXT, false);
    },
    apply: async (edit, s) => {
      const editor = v.window.activeTextEditor;
      if (
        !editor ||
        snapshot()?.editor !== s.editor ||
        editor.document.version !== s.version ||
        !freshClosed(commandStamps)
      )
        return false;
      const advertised = commandCandidate;
      if (
        advertised &&
        advertised.snapshot.uri === s.uri &&
        advertised.snapshot.version === s.version &&
        advertised.snapshot.editor === s.editor
      )
        edit = advertised.edit;
      applying = true;
      pendingApply = { edit, snapshot: s };
      appliedVersion = undefined;
      try {
        const ok = await editor.edit(
          (builder) =>
            builder.replace(
              new v.Range(
                editor.document.positionAt(edit.start),
                editor.document.positionAt(edit.end),
              ),
              edit.text,
            ),
          { undoStopBefore: true, undoStopAfter: true },
        );
        if (ok && editor.document.version === appliedVersion) {
          const pos = editor.document.positionAt(
            edit.postApplyCursor ?? edit.start + edit.text.length,
          );
          navigationExpected = {
            editor: s.editor,
            cursor: edit.postApplyCursor ?? edit.start + edit.text.length,
            version: editor.document.version,
          };
          editor.selection = new v.Selection(pos, pos);
        }
        return ok;
      } finally {
        applying = false;
        pendingApply = undefined;
      }
    },
    reveal: (offset) => {
      const s = snapshot();
      if (s) navigationExpected = { editor: s.editor, cursor: offset, version: s.version };
      preview.reveal(offset);
    },
  });
  function publishCandidate(
    s: ForegroundSnapshot,
    edit: ForegroundEdit,
    diagnostic = beginScope("publication"),
    stamps?: readonly ClosedStamp[],
    continuation = false,
    remainder = false,
  ): boolean {
    if (!freshClosed(stamps)) return false;
    retireNative();
    const previous = publicationScope;
    const previousStamps = publicationStamps;
    const previousContinuation = publicationContinuation;
    const previousRemainder = publicationRemainder;
    publicationScope = diagnostic;
    publicationStamps = stamps;
    publicationContinuation = continuation;
    publicationRemainder = remainder;
    try {
      return coordinator.publish(s, edit);
    } finally {
      publicationScope = previous;
      publicationStamps = previousStamps;
      publicationContinuation = previousContinuation;
      publicationRemainder = previousRemainder;
    }
  }
  acceptance = createAcceptanceController({
    snapshot,
    accept: async () => {
      const sequenceOwner = sequence;
      commandCandidate = nativeCandidate;
      commandStamps = previewStamps;
      commandStampGeneration++;
      const acceptedScope = previewScope;
      try {
        acceptingCommand = true;
        let pending: Promise<boolean>;
        try {
          pending = coordinator.accept();
        } finally {
          acceptingCommand = false;
        }
        const ok = await pending;
        if (!ok || appliedVersion === undefined) {
          discardOwnedSequence(sequenceOwner);
          recordInvalidation(acceptedScope, "stale");
        }
        return ok && appliedVersion !== undefined ? { version: appliedVersion } : false;
      } catch (error) {
        discardOwnedSequence(sequenceOwner);
        throw error;
      } finally {
        commandCandidate = undefined;
      }
    },
    invalidate: () => {
      if (!acknowledgingNative) discardSequence();
      invalidationEpoch++;
      automaticIntent = undefined;
      const pending = pendingTrigger;
      pendingTrigger = undefined;
      if (!acknowledgingNative) recordInvalidation(pending?.scope, "cancelled");
      const invalidatedPreview = previewScope;
      previewScope = undefined;
      if (!acknowledgingNative) recordInvalidation(invalidatedPreview, "stale");
      if (debounce) clearTimeout(debounce);
      debounce = undefined;
      documentSelectionPending = undefined;
      if (navigationExpected?.insertionStart !== undefined) navigationExpected = undefined;
      pendingReuse = undefined;
      retireNative();
      coordinator.invalidate();
    },
    cancelSpeculative: () => {
      if (!preserveSpeculation) anticipation.invalidate();
    },
    publishQueued: (candidate) =>
      publishCandidate(candidate.snapshot, candidate.edit, undefined, commandStamps),
    outcome: (outcome) => {
      if (outcome.kind === "accepted" && sequence) {
        const owner = sequence;
        const step = owner.steps[owner.accepted];
        const change = outcome.record.changes[0];
        if (
          !step ||
          outcome.record.fileId !== step.edit.uri ||
          outcome.record.beforeText !== step.before ||
          change.offset !== step.edit.start ||
          change.removedText !== step.edit.expectedText ||
          change.insertedText !== step.edit.text
        ) {
          discardSequence();
          return;
        }
        owner.accepted++;
        owner.predecessor = snapshot();
        if (!owner.predecessor) {
          discardSequence();
          return;
        }
        queueMicrotask(() => publishSequenceStep(owner));
        return;
      }
      if (outcome.kind === "accepted" && !suppressAcceptanceSpeculation) {
        const epoch = invalidationEpoch;
        const accepted = snapshot();
        queueMicrotask(() => {
          const live = snapshot();
          if (
            epoch === invalidationEpoch &&
            accepted &&
            live &&
            live.editor === accepted.editor &&
            live.uri === accepted.uri &&
            live.version === accepted.version &&
            live.text === accepted.text
          )
            void anticipation.speculate();
        });
      }
    },
  });
  preview = createVSCodeEditPreview({
    vscode: v,
    selector: { scheme: "file" },
    snapshot,
    editorForSnapshot: (s) => {
      const editor = v.window.activeTextEditor;
      return editor && snapshot()?.editor === s.editor ? editor : undefined;
    },
    isContextCurrent: () => {
      if (freshClosed(previewStamps)) return true;
      invalidateFor("context-stale");
      return false;
    },
    lifecycle: {
      navigate: (offset) => {
        if (!freshClosed(previewStamps)) {
          invalidateFor("context-stale");
          return false;
        }
        const previous = publicationScope;
        const previousStamps = publicationStamps;
        const previousContinuation = publicationContinuation;
        const previousRemainder = publicationRemainder;
        publicationScope = previewScope ?? beginScope("publication");
        publicationStamps = previewStamps;
        publicationContinuation = previewContinuation;
        publicationRemainder = remainderContinuation;
        try {
          const navigated = coordinator.navigate(offset);
          const live = snapshot();
          if (navigated && offset !== undefined && live && live.cursor === offset) {
            navigationExpected = { editor: live.editor, cursor: offset, version: live.version };
          }
          return navigated;
        } finally {
          publicationScope = previous;
          publicationStamps = previousStamps;
          publicationContinuation = previousContinuation;
          publicationRemainder = previousRemainder;
        }
      },
      invalidate: (cause) => {
        const candidate = nativeCandidate;
        const document = v.window.activeTextEditor?.document;
        const expected =
          candidate &&
          document &&
          document.uri.toString() === candidate.snapshot.uri &&
          document.version > candidate.snapshot.version &&
          document.getText() ===
            candidate.snapshot.text.slice(0, candidate.edit.start) +
              candidate.edit.text +
              candidate.snapshot.text.slice(candidate.edit.end);
        if (!expected) return invalidateFor(cause);
        const token = nativeToken;
        const diagnostic = previewScope;
        const stamps = previewStamps;
        acknowledgingNative = true;
        try {
          coordinator.invalidate();
        } finally {
          acknowledgingNative = false;
        }
        nativeCandidate = candidate;
        nativeToken = token;
        previewScope = diagnostic;
        previewStamps = stamps;
      },
    },
    onDidAccept: () => {
      if (nativeToken) acknowledgeInline(nativeToken);
    },
  });
  const controlsHost = createVSCodeControlsHost({
    vscode: v,
    workspaceState: context.workspaceState,
    status: status as VSCodeControlsOptions["status"],
    logs,
    isEditorEligible: (editor) => !!snapshot() && editor.selections.length === 1,
    isExcluded: (editor) => !allowed(editor.document.uri),
    environment: process.env,
  });
  controls = createSuggestionControls(
    {
      ...controlsHost,
      onConfigurationChanged: (handler) =>
        controlsHost.onConfigurationChanged(() =>
          withInvalidationCause("configuration-change", handler),
        ),
      onActiveEditorChanged: (handler) =>
        controlsHost.onActiveEditorChanged(() =>
          withInvalidationCause("active-editor-change", handler),
        ),
      hasCredentials: () => !!credentials.acquire(),
    },
    {
      requestManual: () => trigger("manual"),
      invalidate: () => invalidateFor(invalidationCause ?? "controls-change"),
    },
  );
  function acknowledgeInline(token: string) {
    const evidence = nativeReceipts.get(token);
    if (!evidence) {
      if (token === nativeToken) invalidateFor("native-acceptance");
      return;
    }
    nativeReceipts.delete(token);
    if (evidence !== nativeEvidence || !("before" in evidence)) {
      if (
        evidence.selected &&
        evidence.receipt &&
        evidence.tracker.classifyAssistant(evidence.receipt)
      ) {
        historyRevision++;
        evidence.diagnostic?.record("accepted");
      }
      return;
    }
    const acceptedScope = evidence.diagnostic;
    const sequenceOwner = sequence;
    const after = snapshot();
    nativeEvidence = undefined;
    nativeItem = undefined;
    if (after) {
      acknowledgingNative = true;
      const staleContext = !freshClosed(evidence.stamps);
      suppressAcceptanceSpeculation = staleContext;
      const previousStamps = commandStamps;
      const stampGeneration = commandStampGeneration;
      commandStamps = evidence.stamps;
      let accepted: boolean;
      try {
        accepted = acceptance.acknowledgeNative(token, {
          before: evidence.before,
          edit: evidence.edit,
          after,
        });
      } finally {
        acknowledgingNative = false;
        suppressAcceptanceSpeculation = false;
        if (commandStampGeneration === stampGeneration) commandStamps = previousStamps;
      }
      if (!accepted || staleContext) {
        discardOwnedSequence(sequenceOwner);
        if (!accepted) recordInvalidation(acceptedScope, "stale");
      }
      if (accepted && evidence.receipt && evidence.tracker.classifyAssistant(evidence.receipt)) {
        historyRevision++;
      }
      if (accepted) acceptedScope?.record("accepted");
    } else invalidateFor("native-acceptance");
  }
  subscriptions.push(
    v.commands.registerCommand("openaiNextEdit.acknowledgeInline", acknowledgeInline),
    v.commands.registerCommand(ACCEPTANCE_COMMANDS.accept, async () => {
      if (
        inlineBlockedByWidget ||
        continuationValidationPending ||
        (validatingRemainder && validatingRemainder.epoch === invalidationEpoch) ||
        (previewContinuation && !continuationValidated)
      )
        return false;
      const acceptedScope = previewScope;
      const previousGeneration = commandStampGeneration;
      const pending = acceptance.accept();
      const owner =
        commandStampGeneration !== previousGeneration ? commandStampGeneration : undefined;
      try {
        const accepted = await pending;
        if (accepted) acceptedScope?.record("accepted");
        return accepted;
      } finally {
        if (owner !== undefined && commandStampGeneration === owner) commandStamps = undefined;
      }
    }),
    v.commands.registerCommand(ACCEPTANCE_COMMANDS.dismiss, async () => {
      const dismissed = withInvalidationCause("suggestion-dismissed", acceptance.dismiss);
      if (dismissed) await v.commands.executeCommand("editor.action.inlineSuggest.hide");
      return dismissed;
    }),
    v.commands.registerCommand("openaiNextEdit.navigateSuggestion", () => {
      return preview.navigate();
    }),
  );
  subscriptions.push(
    v.workspace.onDidOpenTextDocument((d) => {
      if (!isDiagnosticDocument(d.uri.scheme) && allowed(d.uri)) {
        const text = d.getText();
        observedDocuments.set(d, { version: d.version, text });
        history.open(d.uri.toString(), text);
        historyRevision++;
        invalidateFor("document-opened");
      }
    }),
    v.workspace.onDidChangeWorkspaceFolders(() => {
      invalidateFor("workspace-folders-change");
      revalidateContextPolicy();
    }),
    v.languages.onDidChangeDiagnostics((event) => {
      const active = v.window.activeTextEditor?.document.uri.toString();
      if (active && event.uris.some((uri) => uri.toString() === active)) {
        const before = snapshot();
        const projection = before && projectDiagnostics(before);
        if (projection === diagnosticProjection) return;
        diagnosticProjection = projection;
        if (before && coordinator.continuationCurrent(before)) return;
        if (
          before &&
          validatingRemainder &&
          validatingRemainder.epoch === invalidationEpoch &&
          isSameForegroundSnapshot(validatingRemainder.candidate.snapshot, before) &&
          freshClosed(validatingRemainder.stamps)
        )
          return;
        const candidate = current;
        if (
          remainderContinuation &&
          candidate &&
          before &&
          isForegroundEligible(before) &&
          before.selection.start === before.cursor &&
          before.selection.end === before.cursor &&
          foregroundRequests === 0 &&
          !pendingTrigger &&
          isSameForegroundSnapshot(candidate.snapshot, before) &&
          freshClosed(previewStamps) &&
          controls.canRequest()
        ) {
          // Matching-typing reuse has already cancelled speculation and invalidated
          // any queued speculative start. Recheck files for external races.
          if (freshClosed(previewStamps)) return;
        }
        const intent = automaticIntent;
        const pendingRemainder =
          validatingRemainder &&
          before &&
          validatingRemainder.epoch === invalidationEpoch &&
          isSameForegroundSnapshot(validatingRemainder.candidate.snapshot, before);
        const selection = currentDocumentSelection();
        const epoch = invalidationEpoch;
        invalidateFor("diagnostics-change");
        const after = snapshot();
        if (
          selection?.interimDeadline !== undefined &&
          before &&
          before.editor === selection.editor &&
          before.version === selection.version &&
          isSameForegroundSnapshot(before, after) &&
          Date.now() < selection.interimDeadline &&
          invalidationEpoch === epoch + 1
        ) {
          documentSelectionPending = selection;
          return;
        }
        if (
          (intent || pendingRemainder) &&
          debounce === undefined &&
          before &&
          isSameForegroundSnapshot(before, after) &&
          controls.canRequest() &&
          invalidationEpoch === epoch + 1
        ) {
          documentSelectionPending = selection;
          scheduleAutomatic(automaticDelayMs, intent?.insertion);
        }
      }
    }),
    v.workspace.onDidCloseTextDocument((d) => {
      observedDocuments.delete(d);
      history.close(d.uri.toString());
      invalidateFor("document-closed");
    }),
    v.workspace.onDidChangeTextDocument((event) => {
      const d = event.document;
      if (isDiagnosticDocument(d.uri.scheme)) return;
      if (!allowed(d.uri)) {
        observedDocuments.delete(d);
        invalidateFor("document-change");
        return;
      }
      const previous = observedDocuments.get(d);
      const text = d.getText();
      if (
        event.contentChanges.length === 0 &&
        event.reason === undefined &&
        previous?.version === d.version &&
        previous.text === text
      ) {
        return;
      }
      observedDocuments.set(d, { version: d.version, text });
      if (nativeEvidence) invalidateFor("document-change");
      const candidate = nativeCandidate;
      const expectedApply = pendingApply;
      const appliedChange =
        expectedApply &&
        d.uri.toString() === expectedApply.snapshot.uri &&
        d.version === expectedApply.snapshot.version + 1 &&
        event.contentChanges.length === 1 &&
        event.contentChanges[0].rangeOffset === expectedApply.edit.start &&
        event.contentChanges[0].rangeLength === expectedApply.edit.end - expectedApply.edit.start &&
        event.contentChanges[0].text === expectedApply.edit.text &&
        d.getText() ===
          expectedApply.snapshot.text.slice(0, expectedApply.edit.start) +
            expectedApply.edit.text +
            expectedApply.snapshot.text.slice(expectedApply.edit.end);
      const nativeChange =
        nativeToken &&
        event.reason !== v.TextDocumentChangeReason.Undo &&
        event.reason !== v.TextDocumentChangeReason.Redo &&
        candidate &&
        d.uri.toString() === candidate.snapshot.uri &&
        event.contentChanges.length === 1 &&
        event.contentChanges[0].rangeOffset === candidate.edit.start &&
        event.contentChanges[0].rangeLength === candidate.edit.end - candidate.edit.start &&
        event.contentChanges[0].text === candidate.edit.text &&
        d.getText() ===
          candidate.snapshot.text.slice(0, candidate.edit.start) +
            candidate.edit.text +
            candidate.snapshot.text.slice(candidate.edit.end);
      const historyEvent: HistoryEvent = {
        fileId: d.uri.toString(),
        afterText: d.getText(),
        changes: event.contentChanges.map((c) => ({
          offset: c.rangeOffset,
          length: c.rangeLength,
          text: c.text,
        })),
        origin: appliedChange
          ? "assistant"
          : event.reason === v.TextDocumentChangeReason.Undo
            ? "undo"
            : event.reason === v.TextDocumentChangeReason.Redo
              ? "redo"
              : undefined,
        timestamp: Date.now(),
      };
      const receipt = history.record(
        nativeChange ? { ...historyEvent, provisional: true } : historyEvent,
      );
      historyRevision++;
      if (appliedChange) {
        appliedVersion = d.version;
        pendingApply = undefined;
        return;
      }
      if (nativeChange && candidate) {
        const live = snapshot();
        const cursor =
          candidate.edit.postApplyCursor ?? candidate.edit.start + candidate.edit.text.length;
        nativeEvidence = {
          before: candidate.snapshot,
          uri: candidate.snapshot.uri,
          edit: candidate.edit,
          receipt,
          tracker: history,
          selected:
            !!live &&
            live.editor === candidate.snapshot.editor &&
            live.uri === candidate.snapshot.uri &&
            live.version === candidate.snapshot.version + 1 &&
            live.cursor === cursor &&
            live.selection.start === cursor &&
            live.selection.end === cursor,
          diagnostic: previewScope,
          stamps: previewStamps,
          token: nativeToken!,
        };
        nativeReceipts.set(nativeEvidence.token, nativeEvidence);
        const limit = Math.max(1, numberSetting("historyRecords", 15, 1000));
        if (nativeReceipts.size > limit) nativeReceipts.delete(nativeReceipts.keys().next().value!);
        if (debounce) clearTimeout(debounce);
        debounce = undefined;
        nativeCandidate = undefined;
        return;
      }
      nativeEvidence = undefined;
      nativeCandidate = undefined;
      if (
        event.contentChanges.reduce(
          (sum, change) => sum + change.rangeLength + change.text.length,
          0,
        ) > 1000
      )
        bulkUntil = Date.now() + 1000;
      const oldScope = previewScope;
      const oldStamps = previewStamps;
      const oldContinuation = previewContinuation;
      const old =
        event.reason === v.TextDocumentChangeReason.Undo ||
        event.reason === v.TextDocumentChangeReason.Redo
          ? undefined
          : current;
      const change = event.contentChanges.length === 1 ? event.contentChanges[0] : undefined;
      const insertionStart =
        event.reason === undefined && change?.rangeLength === 0 && change.text.length > 0
          ? change.rangeOffset
          : undefined;
      const placement = change && {
        insertionStart,
        cursor: change.rangeOffset + change.text.length,
      };
      const liveAfterChange = coordinator.canRetainTyping() ? snapshot() : undefined;
      if (
        !old &&
        event.reason === undefined &&
        v.window.activeTextEditor?.document === d &&
        change &&
        placement &&
        liveAfterChange &&
        // A caret placed inside a single insertion has a new suffix.
        !insertionArrival(liveAfterChange, placement) &&
        coordinator.typing(
          {
            ...liveAfterChange,
            cursor: placement.cursor,
            selection: { start: placement.cursor, end: placement.cursor },
          },
          [
            {
              start: change.rangeOffset,
              end: change.rangeOffset + change.rangeLength,
              text: change.text,
            },
          ],
          liveAfterChange,
        )
      ) {
        documentSelectionPending = undefined;
        navigationExpected = expectedAfterChange(liveAfterChange, placement);
        return;
      }
      pendingReuse = undefined;
      invalidateFor("document-change");
      if (v.window.activeTextEditor?.document !== d) return;
      const next = snapshot();
      if (old && next) {
        const reused = reuseCompletion(
          old,
          next,
          event.contentChanges.map((c) => ({
            start: c.rangeOffset,
            end: c.rangeOffset + c.rangeLength,
            text: c.text,
          })),
        );
        if (reused?.kind === "consumed") {
          oldScope?.record("reuse", { reason: "consumed" });
          navigationExpected = { editor: next.editor, version: next.version, cursor: next.cursor };
          return;
        }
        if (reused?.kind === "remainder") {
          const epoch = invalidationEpoch;
          if (oldContinuation) {
            const candidate = reused.candidate;
            navigationExpected = {
              editor: next.editor,
              version: next.version,
              cursor: next.cursor,
            };
            void validateRemainder(candidate, oldStamps)
              .catch(() => ({ status: "unavailable" as const }))
              .then((result) => {
                const live = snapshot();
                if (
                  epoch !== invalidationEpoch ||
                  !live ||
                  !isSameForegroundSnapshot(live, candidate.snapshot)
                )
                  return;
                if (!freshClosed(oldStamps)) {
                  scheduleAutomatic(0);
                  return;
                }
                if (
                  result.status !== "introduced" &&
                  publishCandidate(
                    candidate.snapshot,
                    candidate.edit,
                    oldScope,
                    oldStamps,
                    true,
                    true,
                  )
                ) {
                  oldScope?.record("reuse", { reason: "reused" });
                } else scheduleAutomatic(0);
              });
            return;
          }
          const published = publishCandidate(
            reused.candidate.snapshot,
            reused.candidate.edit,
            oldScope,
            oldStamps,
            oldContinuation,
            oldContinuation,
          );
          if (epoch !== invalidationEpoch) return;
          if (published) {
            oldScope?.record("reuse", { reason: "reused" });
            navigationExpected = {
              editor: next.editor,
              version: next.version,
              cursor: next.cursor,
            };
            return;
          }
        }
        pendingReuse = {
          candidate: old,
          diagnostic: oldScope,
          stamps: oldStamps,
          continuation: oldContinuation,
          changes: event.contentChanges.map((c) => ({
            start: c.rangeOffset,
            end: c.rangeOffset + c.rangeLength,
            text: c.text,
          })),
        };
      }
      const arrival = next && placement ? insertionArrival(next, placement) : undefined;
      if (arrival) pendingReuse = undefined;
      if (next && placement)
        documentSelectionPending = expectedAfterChange(next, placement, arrival);
      scheduleAutomatic(automaticDelayMs, arrival);
    }),
    v.window.onDidChangeTextEditorSelection(async (event) => {
      if (event.textEditor !== v.window.activeTextEditor) return;
      if (!(applying && appliedVersion !== undefined)) {
        const live = snapshot();
        currentDocumentSelection();
        if (
          live &&
          scheduledBlankSelection &&
          isSameForegroundSnapshot(live, scheduledBlankSelection) &&
          !nativeEvidence &&
          !documentSelectionPending &&
          !navigationExpected &&
          !pendingReuse
        )
          return;
        scheduledBlankSelection = undefined;
        const typing = live && coordinator.typingSelection(live);
        const followsTypingSelection =
          event.kind === undefined || event.kind === v.TextEditorSelectionChangeKind?.Keyboard;
        if (typing === "settled") {
          navigationExpected = undefined;
          return;
        }
        if (typing === "interim" && followsTypingSelection) return;
        const scheduledInsertion = automaticIntent?.insertion;
        if (scheduledInsertion && isSameForegroundSnapshot(scheduledInsertion.snapshot, live))
          return;
        const evidence = nativeEvidence;
        if (evidence) {
          const expectedCursor =
            evidence.edit.postApplyCursor ?? evidence.edit.start + evidence.edit.text.length;
          if (
            live &&
            live.editor === evidence.before.editor &&
            live.uri === evidence.before.uri &&
            live.version === evidence.before.version + 1 &&
            live.cursor === expectedCursor &&
            live.selection.start === expectedCursor &&
            live.selection.end === expectedCursor
          ) {
            evidence.selected = true;
            return;
          }
          invalidateFor("selection-change");
        }
        const expectedDocument =
          documentSelectionPending ??
          (navigationExpected?.insertionStart !== undefined ? navigationExpected : undefined);
        if (
          live &&
          documentSelectionPending &&
          live.editor === documentSelectionPending.editor &&
          live.version === documentSelectionPending.version &&
          live.cursor === documentSelectionPending.insertionStart &&
          live.cursor !== documentSelectionPending.cursor &&
          live.selection.start === live.cursor &&
          live.selection.end === live.cursor
        ) {
          const pending = documentSelectionPending;
          automaticIntent = undefined;
          pending.interimDeadline ??= Date.now() + automaticDelayMs;
          clearTimeout(debounce);
          debounce = undefined;
          return;
        }
        const matchingDocument =
          live &&
          expectedDocument &&
          live.editor === expectedDocument.editor &&
          live.version === expectedDocument.version &&
          live.selection.start === live.cursor &&
          live.selection.end === live.cursor;
        const inserted =
          matchingDocument && followsTypingSelection
            ? insertionArrival(live, expectedDocument)
            : undefined;
        const followsDocument =
          matchingDocument && (live.cursor === expectedDocument.cursor || !!inserted);
        documentSelectionPending = undefined;
        const expected = navigationExpected;
        navigationExpected = undefined;
        if (
          live &&
          expected &&
          live.editor === expected.editor &&
          live.version === expected.version &&
          live.cursor === expected.cursor &&
          live.selection.start === expected.cursor &&
          live.selection.end === expected.cursor
        )
          return;
        const pending = pendingReuse;
        pendingReuse = undefined;
        if (pending && live) {
          const reused = reuseCompletion(pending.candidate, live, pending.changes);
          const reuseIntent = automaticIntent;
          const reuseTimer = debounce;
          if (reused?.kind === "consumed") {
            automaticIntent = undefined;
            clearTimeout(reuseTimer);
            debounce = undefined;
            pending.diagnostic?.record("reuse", { reason: "consumed" });
            return;
          }
          if (reused?.kind === "remainder") {
            const epoch = invalidationEpoch;
            automaticIntent = undefined;
            if (pending.continuation) {
              try {
                const syntax = await validateRemainder(reused.candidate, pending.stamps);
                if (syntax.status === "introduced") return;
              } catch {
                // Parser failures preserve normal completion behavior.
              }
              const latest = snapshot();
              if (
                invalidationEpoch !== epoch ||
                debounce !== reuseTimer ||
                !freshClosed(pending.stamps) ||
                !latest ||
                !isSameForegroundSnapshot(reused.candidate.snapshot, latest)
              )
                return;
            }
            const published = publishCandidate(
              reused.candidate.snapshot,
              reused.candidate.edit,
              pending.diagnostic,
              pending.stamps,
              pending.continuation,
              pending.continuation,
            );
            if (invalidationEpoch !== epoch || debounce !== reuseTimer) return;
            if (published) {
              clearTimeout(reuseTimer);
              debounce = undefined;
              pending.diagnostic?.record("reuse", { reason: "reused" });
              return;
            }
            automaticIntent = reuseIntent;
          }
        }
        const prediction =
          isForegroundEligible(live) && controls.canRequest()
            ? anticipation.selectionMatch(live)
            : undefined;
        // A blank line can start a foreground request without waiting for speculation.
        const lookUpPrediction =
          live &&
          (prediction === "ready" || (prediction === "pending" && !isBlankInsertionLine(live)));
        const hadPreview = current !== undefined;
        preserveSpeculation = prediction === "base" || !!lookUpPrediction;
        try {
          invalidateFor("selection-change");
        } finally {
          preserveSpeculation = false;
        }
        const epoch = invalidationEpoch;
        const outbound = lookUpPrediction ? await collect(live) : undefined;
        const latest = snapshot();
        if (invalidationEpoch !== epoch || (live && !isSameForegroundSnapshot(live, latest)))
          return;
        const records = outbound ? await boundedHistory(contextChecks.get(outbound)) : undefined;
        if (
          invalidationEpoch !== epoch ||
          disposed ||
          (records && historyRevisions.get(records) !== historyRevision) ||
          (live && !isSameForegroundSnapshot(live, snapshot()))
        )
          return;
        let suppressedSpeculation = false;
        if (live && outbound && records) {
          const lookup = beginScope("automatic");
          const speculative = takeSpeculative(live, prepare(live, outbound, records));
          if (speculative && acceptance.allowsAutomatic(speculative.edit, live)) {
            const metadata = scopeMetadata.get(lookup)!;
            metadata.relatedRequestId = speculative.origin;
            const edit =
              !speculative.continuation && !dependencies.request
                ? await recognizeMissingImport(live, speculative.edit, new AbortController().signal)
                : speculative.edit;
            let syntaxAccepted = true;
            if (speculative.continuation || speculative.cursorEdit) {
              try {
                const syntax = await compareReplacementDiagnostics({
                  source: live.text,
                  start: edit.start,
                  end: edit.end,
                  insertion: edit.text,
                  languageId: live.languageId,
                });
                syntaxAccepted = syntax.status !== "introduced";
              } catch {
                // Parser failures preserve the normal completion behavior.
              }
            }
            if (
              disposed ||
              invalidationEpoch !== epoch ||
              historyRevisions.get(records) !== historyRevision ||
              !isSameForegroundSnapshot(live, snapshot()) ||
              !freshClosed(contextStamps.get(outbound))
            ) {
              recordInvalidation(lookup, "stale");
              return;
            }
            if (
              syntaxAccepted &&
              publishCandidate(
                live,
                edit,
                lookup,
                contextStamps.get(outbound),
                speculative.continuation,
              )
            ) {
              lookup.record("anticipation", { reason: "reused" });
              return;
            }
            delete metadata.relatedRequestId;
          }
          lookup.record("anticipation", { reason: speculative ? "suppressed" : "cache-miss" });
          suppressedSpeculation = !!speculative;
        }
        if (
          !suppressedSpeculation &&
          isForegroundEligible(live) &&
          controls.canRequest() &&
          isBlankInsertionLine(live)
        ) {
          scheduledBlankSelection = live;
          scheduleAutomatic(automaticDelayMs, inserted);
        } else if (hadPreview) {
          scope = undefined;
          coordinator.contextExited();
        } else if (followsDocument) scheduleAutomatic(automaticDelayMs, inserted);
      }
    }),
    v.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) remember(editor.document.uri);
      history.switchActiveFile();
      invalidateFor("active-editor-change");
    }),
    v.window.onDidChangeWindowState(() => invalidateFor("window-focus-change")),
    v.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("openaiNextEdit")) {
        revision++;
        invalidateFor("configuration-change");
        if (event.affectsConfiguration("openaiNextEdit.exclusions")) {
          revalidateContextPolicy();
        }
        const nextHistoryRecords = numberSetting("historyRecords", 15, 1000);
        const nextHistoryCharacters = numberSetting("historyCharacters", 12000, 1_000_000);
        if (
          (event.affectsConfiguration("openaiNextEdit.historyRecords") ||
            event.affectsConfiguration("openaiNextEdit.historyCharacters")) &&
          (nextHistoryRecords !== historyRecordsLimit ||
            nextHistoryCharacters !== historyCharactersLimit)
        ) {
          historyRecordsLimit = nextHistoryRecords;
          historyCharactersLimit = nextHistoryCharacters;
          nativeReceipts.clear();
          history = createHistory();
          historyRevision++;
          for (const document of v.workspace.textDocuments) {
            if (!isDiagnosticDocument(document.uri.scheme) && allowed(document.uri))
              history.open(document.uri.toString(), document.getText());
          }
        }
        transport?.dispose();
        transport = newTransport();
      }
    }),
  );
  function projectDiagnostics(s: EditorSnapshot): string {
    const document = v.window.activeTextEditor?.document;
    if (
      !document ||
      document.uri.toString() !== s.uri ||
      !v.workspace.textDocuments.includes(document) ||
      !allowed(document.uri)
    )
      return "[]";
    const window = activeContextWindow(s.text, s.cursor, contextWindowOptions());
    return JSON.stringify(contextDiagnostics(readDocumentDiagnostics(document), window));
  }
  function currentDocumentSelection() {
    if (
      documentSelectionPending?.interimDeadline !== undefined &&
      Date.now() >= documentSelectionPending.interimDeadline
    )
      documentSelectionPending = undefined;
    return documentSelectionPending;
  }
  function scheduleAutomatic(delay = automaticDelayMs, insertion?: InsertionArrival) {
    clearTimeout(debounce);
    const intent = { insertion };
    automaticIntent = intent;
    const current = snapshot();
    diagnosticProjection = current && projectDiagnostics(current);
    debounce = setTimeout(() => {
      debounce = undefined;
      if (controls.canRequest())
        void trigger("automatic").finally(() => {
          if (automaticIntent === intent) automaticIntent = undefined;
        });
      else automaticIntent = undefined;
    }, delay);
  }
  function trigger(kind: TriggerKind) {
    if (kind === "automatic" && sequence) return Promise.resolve();
    if (nativeEvidence) invalidateFor("native-acceptance");
    if (
      v.window.activeTextEditor &&
      isDiagnosticDocument(v.window.activeTextEditor.document.uri.scheme)
    )
      return Promise.resolve();
    const currentSnapshot = snapshot();
    const eligible = isForegroundEligible(currentSnapshot) && controls.canRequest();
    const insertion =
      (eligible &&
        settleUnreportedInsertion(
          currentSnapshot,
          currentDocumentSelection() ?? navigationExpected,
        )) ||
      automaticIntent?.insertion;
    if (
      eligible &&
      pendingTrigger &&
      isSameForegroundSnapshot(currentSnapshot, pendingTrigger.snapshot)
    )
      return pendingTrigger.promise;
    if (
      kind === "manual" &&
      eligible &&
      current &&
      isSameForegroundSnapshot(currentSnapshot, current.snapshot)
    )
      return Promise.resolve();
    if (kind === "manual") {
      withInvalidationCause("request-superseded", discardSequence);
      invalidationEpoch++;
      automaticIntent = undefined;
      clearTimeout(debounce);
      debounce = undefined;
      documentSelectionPending = undefined;
      if (navigationExpected?.insertionStart !== undefined) navigationExpected = undefined;
      pendingReuse = undefined;
    }
    if (pendingTrigger)
      recordInvalidation(
        pendingTrigger.scope,
        "cancelled",
        eligible ? "request-superseded" : "request-ineligible",
      );
    scope = beginScope(kind);
    if (!eligible) {
      scope.record("eligibility", { reason: "ineligible" });
      invalidateFor("request-ineligible");
      return Promise.resolve();
    }
    let resolveAttempt!: () => void;
    let rejectAttempt!: (reason: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveAttempt = resolve;
      rejectAttempt = reject;
    });
    const attempt: NonNullable<typeof pendingTrigger> = {
      snapshot: currentSnapshot,
      scope,
      promise,
      insertedSpan:
        insertion && isSameForegroundSnapshot(insertion.snapshot, currentSnapshot)
          ? insertion.span
          : undefined,
    };
    pendingTrigger = attempt;
    attempt.scope.record("eligibility", { reason: "eligible" });
    if (pendingTrigger !== attempt) {
      resolveAttempt();
      return promise;
    }
    foregroundRequests++;
    withInvalidationCause("request-superseded", anticipation.foregroundStarted);
    const started = performance.now();
    const work = withInvalidationCause("request-superseded", () =>
      coordinator.trigger(kind),
    ).finally(() => {
      const owner = attempt.sequence;
      if (
        owner &&
        sequence === owner &&
        owner.accepted === 0 &&
        (!owner.firstPresented ||
          !current ||
          !isSameForegroundSnapshot(current.snapshot, owner.origin) ||
          current.edit.start !== owner.steps[0].edit.start ||
          current.edit.end !== owner.steps[0].edit.end ||
          current.edit.text !== owner.steps[0].edit.text)
      )
        discardSequence();
      if (pendingTrigger === attempt) pendingTrigger = undefined;
      foregroundRequests--;
      anticipation.recordForegroundWait(performance.now() - started);
    });
    void work.then(resolveAttempt, rejectAttempt);
    return promise;
  }
  saveRecent(recent);
  const activeEditor = v.window.activeTextEditor;
  if (activeEditor) remember(activeEditor.document.uri);
  const result: ExtensionSession = {
    snapshot,
    trigger,
    publish: (s, edit) => publishCandidate(s, edit),
    enqueue: (s, edit) => acceptance.enqueue(edit, s),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (debounce) clearTimeout(debounce);
      withInvalidationCause("session-disposed", acceptance.dispose);
      anticipation.dispose();
      coordinator.dispose();
      transport?.dispose();
      inline.dispose();
      preview.dispose();
      controls.dispose();
      credentials.dispose();
      nativeReceipts.clear();
      subscriptions.forEach((item) => item.dispose());
    },
  };
  context.subscriptions.push(result);
  logs.appendLine("Extension active.");
  return result;
}
