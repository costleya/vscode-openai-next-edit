import * as fs from "node:fs";
import * as crypto from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import * as transport from "./transport";
import * as diagnostics from "./diagnostics";
import * as calibration from "./calibration";
import * as widget from "./widget";
import { createSnippetReadonly, snippetReadonlyScenarios } from "./snippet-readonly";
import editorScenarios from "./editor-scenarios.json";
import type {
  EditorSnapshot,
  ExtensionSession,
  SessionObservation,
} from "../../../src/shared/contracts";
import type { ForegroundEdit } from "../../../src/lifecycle";

type MatrixState = {
  mode: string;
  root: string;
  previousKey: string | undefined;
  disposables: vscode.Disposable[];
  events: Record<string, unknown>[];
  observations: Record<string, string | number>[];
  requests: number;
  allowed: Set<string>;
  snippetAllowed: Set<string>;
  documents: Map<string, { text: string; version: number; isDirty: boolean }>;
  result: string;
  holdNext: boolean;
  held: {
    id: number;
    resolve: (edit: ForegroundEdit | undefined) => void;
    edit: ForegroundEdit | undefined;
  }[];
  session?: ExtensionSession;
  transport?: ReturnType<typeof transport.install>;
  dir?: string;
  scenario: string;
  snippet?: ReturnType<typeof createSnippetReadonly>;
};
let state: MatrixState | undefined;
let fixtureContext: vscode.ExtensionContext;
type ReadyMatrixState = MatrixState & {
  session: ExtensionSession;
  transport: ReturnType<typeof transport.install>;
};
function ready(current: MatrixState): ReadyMatrixState {
  if (!current.session || !current.transport) throw Error("Fixture session is not ready");
  return current as ReadyMatrixState;
}
const snippetInput = { extension: "ts", text: editorScenarios.snippetText, cursorMarker: "\n}" };
const variants: Record<
  string,
  {
    extension: string;
    text: string;
    cursorMarker: string;
    defaultEditorResult: string;
    defaultTransportResult: string;
  }
> = {
  ...editorScenarios.variants,
  baseline: { ...editorScenarios.variants.baseline, ...snippetInput },
  readonlyVirtual: { ...editorScenarios.variants.readonlyVirtual, ...snippetInput },
  readonlyFile: { ...editorScenarios.variants.readonlyFile, ...snippetInput },
  diffOriginal: { ...editorScenarios.variants.diffOriginal, ...snippetInput },
  readonlyDiff: { ...editorScenarios.variants.readonlyDiff, ...snippetInput },
  scrollableMultiline: {
    ...editorScenarios.variants.scrollableMultiline,
    extension: "ts",
    text:
      Array.from({ length: 120 }, (_, i) => `// before ${String(i + 1).padStart(3, "0")}\n`).join(
        "",
      ) +
      "function double(value: number) {\n    \n}\n" +
      Array.from({ length: 120 }, (_, i) => `// after ${String(i + 1).padStart(3, "0")}\n`).join(
        "",
      ),
    cursorMarker: "\n}",
  },
  oversized: {
    ...editorScenarios.variants.oversized,
    extension: "txt",
    text: "x".repeat(1000001),
    cursorMarker: "x",
  },
};
function guard() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length !== 1 || folders[0].uri.scheme !== "file")
    throw Error("One disposable file workspace required");
  const root = folders[0].uri.fsPath;
  if (
    fs.readFileSync(path.join(root, ".next-edit-fixture"), "utf8") !==
    "controlled-editor-fixture-v1"
  )
    throw Error("Invalid fixture marker");
  if (
    vscode.workspace.getConfiguration("nextEditInstalledMatrix").inspect("disposableProfile")
      ?.globalValue !== true
  )
    throw Error("User-level disposable profile opt-in required");
  if (
    !state &&
    vscode.workspace.getConfiguration("openaiNextEdit").get("anticipation", false) !== false
  )
    throw Error("Anticipation must initially be disabled");
  return root;
}
function guardSnippetAnticipation() {
  if (vscode.workspace.getConfiguration("openaiNextEdit").get("anticipation", false) !== false)
    throw Error("Snippet scenarios require anticipation disabled");
}
function event(type: string, data: Record<string, unknown> = {}, current = state) {
  if (current && state === current)
    current.events.push({ type, time: Date.now(), observedAtMs: performance.now(), ...data });
}
function stop() {
  const current = state;
  if (!current) return;
  state = undefined;
  try {
    current.session?.dispose();
    for (const pending of current.held) pending.resolve(undefined);
  } finally {
    try {
      current.transport?.dispose();
    } finally {
      try {
        for (const disposable of current.disposables) disposable.dispose();
      } finally {
        if (process.env.OPENAI_API_KEY === "fixture-only-no-network") {
          if (current.previousKey === undefined) delete process.env.OPENAI_API_KEY;
          else process.env.OPENAI_API_KEY = current.previousKey;
        }
      }
    }
  }
}
async function start(mode = "editor") {
  const root = guard();
  if (state) {
    if (state.root !== root) throw Error("Workspace changed");
    if (state.mode !== mode) throw Error("Dispose before changing mode");
    return ready(state);
  }
  const extension = vscode.extensions.getExtension("costleya.openai-next-edit");
  if (!extension) throw Error("Product extension missing");
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fixture-only-no-network";
  const current: MatrixState = {
    mode,
    root,
    previousKey,
    disposables: [],
    events: [],
    observations: [],
    requests: 0,
    allowed: new Set(),
    snippetAllowed: new Set(),
    documents: new Map(),
    result: "continuation",
    holdNext: false,
    held: [],
    scenario: "",
  };
  state = current;
  try {
    // Install before activation in both modes; no fetch may escape this host while active.
    current.transport = transport.install(
      (type, data) => {
        if (state === current) event(type, data);
      },
      () => {
        const snapshot = current.session?.snapshot();
        return !!snapshot && current.allowed.has(snapshot.uri);
      },
    );
    await extension.activate();
    const product: typeof import("../../../src/extension") = require(
      path.join(extension.extensionPath, extension.packageJSON.main),
    );
    if (typeof product.createExtensionSession !== "function")
      throw Error("Session export unavailable");
    product.deactivate();
    const workspaceState: vscode.Memento = {
      keys: () =>
        fixtureContext.workspaceState
          .keys()
          .filter((key) => key.startsWith("matrix-session:"))
          .map((key) => key.slice("matrix-session:".length)),
      get: <T>(key: string, fallback?: T) =>
        fixtureContext.workspaceState.get(`matrix-session:${key}`, fallback as T),
      update: (key: string, value: unknown) =>
        fixtureContext.workspaceState.update(`matrix-session:${key}`, value),
    };
    const observeDiagnostic = (observation: SessionObservation) => {
      const safe = diagnostics.observation({ ...observation });
      if (safe && state === current) current.observations.push(safe);
    };
    const dependencies =
      mode === "transport"
        ? { observeDiagnostic }
        : {
            observeDiagnostic,
            request: async (snapshot: EditorSnapshot, signal: AbortSignal) => {
              const id = ++current.requests;
              event(
                "request",
                { id, allowed: current.allowed.has(snapshot.uri), result: current.result },
                current,
              );
              signal.addEventListener("abort", () => event("abort", { id }, current), {
                once: true,
              });
              if (!current.allowed.has(snapshot.uri)) return undefined;
              const edit = makeEdit(snapshot, current.result);
              if (current.holdNext) {
                current.holdNext = false;
                return new Promise<ForegroundEdit | undefined>((resolve) => {
                  current.held.push({ id, resolve, edit });
                  event("held", { id }, current);
                });
              }
              event("response", { id }, current);
              return edit;
            },
          };
    const widgetFixture = widget.install(vscode, current, (type, data) =>
      event(type, data, current),
    );
    current.disposables.push(widgetFixture);
    current.session = product.createExtensionSession(
      widgetFixture.api,
      { subscriptions: current.disposables, workspaceState },
      dependencies,
    );
    current.disposables.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (current.allowed.has(e.document.uri.toString())) {
          current.documents.set(e.document.uri.toString(), {
            text: e.document.getText(),
            version: e.document.version,
            isDirty: e.document.isDirty,
          });
          event(
            "documentChange",
            {
              version: e.document.version,
              changeCount: e.contentChanges.length,
              removedLength: e.contentChanges.reduce((sum, change) => sum + change.rangeLength, 0),
              insertedLength: e.contentChanges.reduce((sum, change) => sum + change.text.length, 0),
              isDirty: e.document.isDirty,
            },
            current,
          );
        }
      }),
    );
    current.disposables.push(
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (current.allowed.has(e.textEditor.document.uri.toString()))
          event(
            "selectionChange",
            { cursor: e.textEditor.document.offsetAt(e.selections[0].active) },
            current,
          );
      }),
    );
    current.disposables.push(
      vscode.languages.onDidChangeDiagnostics((e) => {
        const count = e.uris.filter((uri) => current.allowed.has(uri.toString())).length;
        const activeUri = vscode.window.activeTextEditor?.document.uri.toString();
        const activePreparedAffected =
          !!activeUri &&
          current.allowed.has(activeUri) &&
          e.uris.some((uri) => uri.toString() === activeUri);
        event(
          "diagnosticsChange",
          { preparedAffected: count > 0, preparedCount: count, activePreparedAffected },
          current,
        );
      }),
    );
    current.disposables.push(
      vscode.window.onDidChangeWindowState((e) =>
        event("windowFocus", { focused: e.focused }, current),
      ),
    );
    current.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) =>
        event(
          "activeEditorChange",
          { prepared: !!editor && current.allowed.has(editor.document.uri.toString()) },
          current,
        ),
      ),
    );
    current.disposables.push(
      vscode.window.onDidChangeTextEditorVisibleRanges((e) => {
        if (current.allowed.has(e.textEditor.document.uri.toString()))
          event(
            "visibleRangesChange",
            {
              active: e.textEditor === vscode.window.activeTextEditor,
              count: e.visibleRanges.length,
              topLine: e.visibleRanges.length ? e.visibleRanges[0].start.line : null,
            },
            current,
          );
      }),
    );
    return ready(current);
  } catch (error) {
    stop();
    throw error;
  }
}
function makeEdit(s: EditorSnapshot, kind: string): ForegroundEdit | undefined {
  if (kind === "none") return undefined;
  if (kind === "deletion" || kind === "multilineReplacement") {
    const { anchor, text } = editorScenarios.anchoredEdits[kind];
    const start = s.text.indexOf(anchor);
    if (start < 0) return undefined;
    return {
      start,
      end: start + anchor.length,
      text,
    };
  }

  if (kind === "distant") {
    const { anchor, text } = editorScenarios.anchoredEdits.distant;
    const start = s.text.lastIndexOf(anchor);
    return { start, end: start + anchor.length, text };
  }
  if (["unicodeExplicit", "unicodeDefault", "invalidSurrogate", "invalidCRLF"].includes(kind)) {
    const { anchor, text } = editorScenarios.anchoredEdits.unicode;
    const start = s.text.indexOf(anchor);
    const edit: { start: number; end: number; text: string; postApplyCursor?: number } = {
      start,
      end: start + anchor.length,
      text,
    };
    if (kind === "unicodeExplicit") edit.postApplyCursor = 0;
    if (kind === "invalidSurrogate") edit.postApplyCursor = s.text.indexOf("😀") + 1;
    if (kind === "invalidCRLF") edit.postApplyCursor = s.text.indexOf("\r\n") + 1;
    return edit;
  }
  if (kind === "reuseExplicit")
    return {
      start: s.cursor,
      end: s.cursor,
      text: editorScenarios.insertions.reuse,
      postApplyCursor: 0,
    };
  const text = (editorScenarios.insertions as Record<string, string>)[kind];
  return { start: s.cursor, end: s.cursor, text };
}
async function prepare(requested?: unknown) {
  if (
    requested !== undefined &&
    (typeof requested !== "string" || !Object.hasOwn(variants, requested))
  )
    throw Error("Unknown synthetic scenario");
  const c = await start(state?.mode ?? "editor");
  const choice =
    typeof requested === "string"
      ? requested
      : await vscode.window.showQuickPick(Object.keys(variants), {
          placeHolder: "Synthetic scenario",
        });
  if (!choice) return;
  guard();
  const snippetScenario = snippetReadonlyScenarios.find((name) => name === choice);
  if (snippetScenario && c.mode !== "editor") throw Error("Snippet scenarios require editor mode");
  if (snippetScenario) guardSnippetAnticipation();
  const {
    extension: ext,
    text,
    cursorMarker: marker,
    defaultEditorResult,
    defaultTransportResult,
  } = variants[choice];
  const dir = fs.mkdtempSync(path.join(c.root, "matrix-run-"));
  c.result = defaultEditorResult;
  c.transport.select(defaultTransportResult, { matchRoute: true });
  c.scenario = choice;
  c.dir = dir;
  if (snippetScenario) {
    c.snippet ??= createSnippetReadonly(vscode, {
      allow: (uri) => {
        c.allowed.add(uri.toString());
        c.snippetAllowed.add(uri.toString());
      },
      track: (document) =>
        c.documents.set(document.uri.toString(), {
          text: document.getText(),
          version: document.version,
          isDirty: document.isDirty,
        }),
      disposables: c.disposables,
    });
    await c.snippet.prepare(snippetScenario, dir, text);
    event("prepared", { scenario: choice, defaultEditorResult, defaultTransportResult });
    return;
  }
  const filename = path.join(dir, `input.${ext}`);
  fs.writeFileSync(filename, text, { flag: "wx" });
  const uri = vscode.Uri.file(filename);
  c.allowed.add(uri.toString());
  const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
  c.documents.set(uri.toString(), {
    text: editor.document.getText(),
    version: editor.document.version,
    isDirty: editor.document.isDirty,
  });
  const offset =
    choice === "widgetMultiline"
      ? text.indexOf(marker) + marker.length
      : choice === "multilinePython"
        ? text.length - 1
        : choice === "unicodeCRLF"
          ? text.lastIndexOf(marker)
          : text.indexOf(marker);
  editor.selection = new vscode.Selection(
    editor.document.positionAt(offset),
    editor.document.positionAt(offset),
  );
  if (choice === "scrollableMultiline")
    editor.revealRange(
      new vscode.Range(editor.selection.active, editor.selection.active),
      vscode.TextEditorRevealType.InCenter,
    );
  event("prepared", { scenario: choice, defaultEditorResult, defaultTransportResult });
}
async function chooseResult() {
  const c = await start(state?.mode ?? "editor");
  const choice = await vscode.window.showQuickPick(editorScenarios.results, {
    placeHolder: "Controlled response for subsequent requests",
  });
  if (choice) {
    c.result = choice;
    event("resultSelected", { result: choice });
  }
}
async function stage() {
  const c = await start(state?.mode ?? "editor");
  if (snippetReadonlyScenarios.some((name) => name === c.scenario)) guardSnippetAnticipation();
  const snapshot = c.session.snapshot();
  if (!snapshot || !c.allowed.has(snapshot.uri))
    throw Error("Stage requires a prepared synthetic document");
  event("manualTrigger");
  // Deliberately do not block the command queue on a held response.
  c.session.trigger("manual").then(
    () => event("triggerCompleted", {}, c),
    () => event("triggerError", { category: "rejected" }, c),
  );
}
async function checkpoint() {
  const c = await start(state?.mode ?? "editor");
  guard();
  if (!c.dir) throw Error("Prepare a scenario first");
  const editor = vscode.window.activeTextEditor;
  const synthetic = editor && c.allowed.has(editor.document.uri.toString());
  const doc = synthetic ? editor.document : undefined;
  const snapshot = synthetic ? c.session.snapshot() : undefined;
  const content = (text: string) =>
    text.length > 100000
      ? {
          lengthUTF16: text.length,
          sha256: crypto.createHash("sha256").update(text, "utf8").digest("hex"),
        }
      : { text };
  const documents = [...c.allowed].map((uri) => {
    const parsed = vscode.Uri.parse(uri);
    const open = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === uri && !d.isClosed,
    );
    const last = c.documents.get(uri);
    const text = open ? open.getText() : last?.text;
    const saved = parsed.scheme === "file" ? content(fs.readFileSync(parsed.fsPath, "utf8")) : null;
    return {
      category: "synthetic-file",
      scheme: parsed.scheme,
      basename: path.basename(parsed.fsPath),
      open: !!open,
      buffer: text === undefined ? null : content(text),
      version: open ? open.version : last?.version,
      isDirty: open ? open.isDirty : last?.isDirty,
      writableFileSystem: c.snippet
        ? vscode.workspace.fs.isWritableFileSystem(parsed.scheme)
        : undefined,
      saved,
    };
  });
  const receipt = {
    mode: c.mode,
    diagnostics: diagnostics.summarize(vscode.workspace.textDocuments),
    observations: c.observations,
    observationClock: "extension-host performance clock; separate from wall time",
    documents,
    time: Date.now(),
    scenario: c.scenario,
    settings: c.snippet?.checkpointSettings(),
    vscode: vscode.version,
    requests: c.requests,
    events: c.events,
    document: doc
      ? {
          ...content(doc.getText()),
          version: doc.version,
          cursor: doc.offsetAt(editor!.selection.active),
          selectionStart: doc.offsetAt(editor!.selection.start),
          selectionEnd: doc.offsetAt(editor!.selection.end),
          saved:
            doc.uri.scheme === "file" ? content(fs.readFileSync(doc.uri.fsPath, "utf8")) : null,
          isDirty: doc.isDirty,
          writableFileSystem: c.snippet
            ? vscode.workspace.fs.isWritableFileSystem(doc.uri.scheme)
            : undefined,
        }
      : null,
    snapshot:
      snapshot && doc && snapshot.uri === doc.uri.toString()
        ? {
            ...content(snapshot.text),
            version: snapshot.version,
            cursor: snapshot.cursor,
            selectionStart: snapshot.selection.start,
            selectionEnd: snapshot.selection.end,
            readOnly: snapshot.readOnly,
            snippetActive: snapshot.snippetActive,
          }
        : null,
  };
  const name = fs.mkdtempSync(path.join(c.dir, "checkpoint-"));
  fs.writeFileSync(path.join(name, "receipt.json"), JSON.stringify(receipt, null, 2), {
    flag: "wx",
  });
}
async function queue() {
  const c = await start(state?.mode ?? "editor");
  const s = c.session.snapshot();
  if (!s) throw Error("No snapshot");
  if (!c.allowed.has(s.uri)) throw Error("Queue requires a prepared synthetic document");
  if (c.scenario === "queuedInsertion") {
    const first = s.cursor,
      second = s.text.indexOf("old");
    if (first !== s.text.indexOf(";") || second < first)
      throw Error("Unexpected queued insertion snapshot");
    const text = s.text.slice(0, first) + "new" + s.text.slice(first);
    const predicted = {
      ...s,
      text,
      version: s.version + 1,
      cursor: first + 3,
      selection: { start: first + 3, end: first + 3 },
    };
    const queued = c.session.enqueue(predicted, {
      start: second + 3,
      end: second + 6,
      text: "new",
    });
    const published = c.session.publish(s, { start: first, end: first, text: "new" });
    event("queuePublished", { queued, published });
    return;
  }
  const first = s.text.indexOf("old"),
    second = s.text.lastIndexOf("old");
  if (first < 0 || second === first) throw Error("Use queued scenario");
  const text = s.text.slice(0, first) + "new" + s.text.slice(first + 3);
  const predicted = {
    ...s,
    text,
    version: s.version + 1,
    cursor: 0,
    selection: { start: 0, end: 0 },
  };
  const queued = c.session.enqueue(predicted, { start: second, end: second + 3, text: "new" });
  const published = c.session.publish(s, {
    start: first,
    end: first + 3,
    text: "new",
    postApplyCursor: 0,
  });
  event("queuePublished", { queued, published });
}
async function exclusions() {
  const root = guard();
  const choice = await vscode.window.showQuickPick(["Inspect", "Exclude prepared file", "Restore"]);
  if (!choice) return;
  const config = vscode.workspace.getConfiguration("openaiNextEdit");
  const key = "matrix-exclusions-restore";
  const saved = fixtureContext.workspaceState.get<{
    root: string;
    present: boolean;
    original: string[] | undefined;
    effective: string[];
  }>(key);
  const explicit = config.inspect("exclusions")?.globalValue;
  const effective = config.get("exclusions");
  const valid = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string");
  if ((explicit !== undefined && !valid(explicit)) || !valid(effective))
    throw Error("Invalid targeted exclusion setting");
  if (choice === "Inspect") {
    event("exclusionInspected", {
      explicitPresent: explicit !== undefined,
      effectiveCount: effective.length,
      restorationPending: !!saved,
    });
    await vscode.window.showInformationMessage(
      `Matrix exclusions inspected: explicit=${explicit !== undefined}, count=${effective.length}, restorePending=${!!saved}`,
    );
    return;
  }
  if (choice === "Restore") {
    if (!saved || saved.root !== root) throw Error("No targeted restoration for this workspace");
    const original = saved.present ? saved.original : undefined;
    await config.update("exclusions", original, vscode.ConfigurationTarget.Global);
    if (
      JSON.stringify(config.inspect("exclusions")?.globalValue) !== JSON.stringify(original) ||
      JSON.stringify(vscode.workspace.getConfiguration("openaiNextEdit").get("exclusions")) !==
        JSON.stringify(saved.effective)
    )
      throw Error("Targeted exclusion restoration not verified; retain receipt");
    await fixtureContext.workspaceState.update(key, undefined);
    event("exclusionRestored", { verified: true });
    await vscode.window.showInformationMessage("Matrix exclusions restored and verified");
    return;
  }
  if (saved) throw Error("Restore the previous targeted exclusion first");
  const editor = vscode.window.activeTextEditor;
  if (
    !state ||
    state.root !== root ||
    !editor ||
    !state.allowed.has(editor.document.uri.toString())
  )
    throw Error("Active prepared synthetic file required");
  const relative = path.relative(root, editor.document.uri.fsPath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    throw Error("Prepared file outside fixture workspace");
  const applied = [...new Set([...effective, relative.split(path.sep).join("/")])];
  await fixtureContext.workspaceState.update(key, {
    root,
    present: explicit !== undefined,
    original: explicit,
    effective: [...effective],
    applied,
  });
  await config.update("exclusions", applied, vscode.ConfigurationTarget.Global);
  if (
    JSON.stringify(vscode.workspace.getConfiguration("openaiNextEdit").get("exclusions")) !==
    JSON.stringify(applied)
  ) {
    await config.update("exclusions", explicit, vscode.ConfigurationTarget.Global);
    if (
      JSON.stringify(config.inspect("exclusions")?.globalValue) === JSON.stringify(explicit) &&
      JSON.stringify(vscode.workspace.getConfiguration("openaiNextEdit").get("exclusions")) ===
        JSON.stringify(effective)
    )
      await fixtureContext.workspaceState.update(key, undefined);
    throw Error("Exclusion did not take effect; rollback attempted, inspect restoration receipt");
  }
  event("exclusionApplied", { verified: true });
  await vscode.window.showInformationMessage(
    "Matrix exclusion applied and effective value verified",
  );
}
export const activate = (context: vscode.ExtensionContext) => {
  fixtureContext = context;
  let commandChain = Promise.resolve();
  const serial = (action: () => Promise<void>) => {
    const run = commandChain.then(action);
    commandChain = run.catch(() => {});
    return run;
  };
  const register = (name: string, action: () => Promise<void>) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(`nextEditMatrix.${name}`, () =>
        serial(async () => {
          guard();
          await action();
        }),
      ),
    );
  register("startTransport", async () => {
    await start("transport");
  });
  register("transport", async () => {
    const c = await start("transport");
    const choice = await vscode.window.showQuickPick(editorScenarios.transportResults, {
      placeHolder: "Controlled transport response",
    });
    if (choice) {
      c.transport.select(choice);
      event("transportSelected", { variant: choice });
    }
  });
  register("exclusions", exclusions);
  context.subscriptions.push(
    vscode.commands.registerCommand("nextEditMatrix.prepare", (name?: unknown) =>
      serial(async () => {
        guard();
        await prepare(name);
      }),
    ),
  );
  register("result", chooseResult);
  register("stage", stage);
  register("hold", async () => {
    const c = await start(state?.mode ?? "editor");
    c.holdNext = true;
    event("holdArmed");
  });
  register("release", async () => {
    const c = await start(state?.mode ?? "editor");
    if (c.mode === "transport") {
      if (!c.transport.release()) throw Error("No held transport response");
      return;
    }
    const item = c.held.shift();
    if (!item) throw Error("No held response");
    event("released", { id: item.id });
    item.resolve(item.edit);
  });
  register("inline", async () => {
    await start(state?.mode ?? "editor");
    event("nativeInlineTrigger");
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  });
  register("snippet", async () => {
    const c = await start(state?.mode ?? "editor");
    guardSnippetAnticipation();
    const editor = vscode.window.activeTextEditor;
    if (
      !snippetReadonlyScenarios.some((name) => name === c.scenario) ||
      !editor ||
      !c.snippetAllowed.has(editor.document.uri.toString()) ||
      !c.snippet
    )
      throw Error("Snippet requires an active prepared snippet document");
    if (!(await c.snippet.insertSnippet(editor))) {
      event("snippetRejected", {}, c);
      throw Error("Snippet insertion rejected");
    }
    event("snippetInserted");
  });
  register("visibleThenSnippet", async () => {
    const c = await start(state?.mode ?? "editor");
    guardSnippetAnticipation();
    if (!snippetReadonlyScenarios.some((name) => name === c.scenario))
      throw Error("Prepare a snippet scenario first");
    const snapshot = c.session.snapshot();
    const editor = vscode.window.activeTextEditor;
    if (
      !snapshot ||
      !c.snippetAllowed.has(snapshot.uri) ||
      editor?.document.uri.toString() !== snapshot.uri
    )
      throw Error("Stage requires a prepared snippet document");
    const preparedDir = c.dir;
    const scenario = c.scenario;
    event("manualTrigger");
    void c.session
      .trigger("manual")
      .then(async () => {
        event("triggerCompleted", {}, c);
        if (
          state !== c ||
          c.dir !== preparedDir ||
          c.scenario !== scenario ||
          vscode.window.activeTextEditor?.document.uri.toString() !== snapshot.uri
        )
          return;
        guardSnippetAnticipation();
        event("nativeInlineTrigger", {}, c);
        await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
      })
      .catch(() => event("triggerError", { category: "rejected" }, c));
  });
  register("bulk", async () => {
    const c = await start(state?.mode ?? "editor");
    const editor = vscode.window.activeTextEditor;
    if (!editor || !c.allowed.has(editor.document.uri.toString()))
      throw Error("Bulk edit requires a prepared synthetic document");
    event("bulkBegin", { requests: c.requests });
    const changed = await editor.edit((edit) =>
      edit.insert(editor.selection.active, "x".repeat(1001)),
    );
    event("bulkEdited", { changed, requests: c.requests });
    if (!changed) throw Error("Bulk edit rejected");
    await stage();
  });
  register("nativeAction", async () => {
    const c = await start(state?.mode ?? "editor");
    const actions: Record<string, string> = {
      request: "openaiNextEdit.requestSuggestion",
      navigate: "openaiNextEdit.navigateSuggestion",
      accept: "openaiNextEdit.acceptSuggestion",
      dismiss: "openaiNextEdit.dismissSuggestion",
      nativeHide: "editor.action.inlineSuggest.hide",
      nativeCommit: "editor.action.inlineSuggest.commit",
      showWidget: "editor.action.triggerSuggest",
    };
    const choice = await vscode.window.showQuickPick(Object.keys(actions), {
      placeHolder: "Execute a registered command (bypasses palette enablement)",
    });
    if (!choice) return;
    guard();
    const editor = vscode.window.activeTextEditor;
    if (!editor || !c.allowed.has(editor.document.uri.toString()))
      throw Error("Native action requires a prepared synthetic document");
    event("nativeActionStarted", { action: choice });
    if (choice === "request") {
      Promise.resolve()
        .then(() => vscode.commands.executeCommand(actions[choice]))
        .then(
          () => event("nativeActionFinished", { action: choice }, c),
          () => event("nativeActionError", { action: choice, category: "command-failed" }, c),
        );
      return;
    }
    try {
      await vscode.commands.executeCommand(actions[choice]);
      event("nativeActionFinished", { action: choice }, c);
    } catch {
      event("nativeActionError", { action: choice, category: "command-failed" }, c);
      throw Error("Native action command failed");
    }
  });
  register("performanceSmoke", async () => {
    const workspace = fs.realpathSync(guard());
    const settings = vscode.workspace.getConfiguration("nextEditInstalledMatrix");
    const checkoutValue = settings.inspect("benchmarkCheckout")?.globalValue;
    if (typeof checkoutValue !== "string" || !path.isAbsolute(checkoutValue))
      throw Error("Performance checkout user setting required");
    const root = fs.realpathSync(checkoutValue);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    if (manifest.name !== "openai-next-edit" || manifest.publisher !== "costleya")
      throw Error("Invalid performance checkout");
    const expected = path.join(root, "acceptance", "performance", "smoke-editor.cjs");
    if (!fs.existsSync(expected)) throw Error("Performance checkout must contain the #59 runner");
    const entry = fs.realpathSync(expected);
    if (entry !== expected) throw Error("Invalid performance entry");
    type Bounds = { x: number; y: number; width: number; height: number };
    type WindowProof = {
      windowId: number;
      ownerPid: number;
      originalMainPid: number;
      frontmostPid: number;
      title: string;
      focusedWindowTitle: string;
      bounds: Bounds;
      focusedBounds: Bounds;
      onScreen: boolean;
      matchingOwnedTitles: number;
      observedAtUnixMs: number;
      workspace: string;
    };
    const run = settings.inspect<{
      outputDir: string;
      recorderPath: string;
      verifiedWindow: WindowProof;
    }>("performanceRun")?.globalValue;
    const proof = run?.verifiedWindow;
    const positiveId = (n: number) => Number.isSafeInteger(n) && n > 0;
    const boundsValid = (b: Bounds) =>
      b && [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width > 0 && b.height > 0;
    const sameBounds = (a: Bounds, b: Bounds) =>
      (["x", "y", "width", "height"] as const).every((k) => a[k] === b[k]);
    const age = Date.now() - (proof?.observedAtUnixMs ?? NaN);
    if (
      !run ||
      typeof run.outputDir !== "string" ||
      !path.isAbsolute(run.outputDir) ||
      typeof run.recorderPath !== "string" ||
      !path.isAbsolute(run.recorderPath) ||
      !proof ||
      !positiveId(proof.windowId) ||
      !positiveId(proof.ownerPid) ||
      proof.ownerPid !== proof.originalMainPid ||
      proof.ownerPid !== proof.frontmostPid ||
      typeof proof.title !== "string" ||
      !proof.title.includes(path.basename(workspace)) ||
      proof.title !== proof.focusedWindowTitle ||
      !boundsValid(proof.bounds) ||
      !boundsValid(proof.focusedBounds) ||
      !sameBounds(proof.bounds, proof.focusedBounds) ||
      proof.onScreen !== true ||
      proof.matchingOwnedTitles !== 1 ||
      !Number.isSafeInteger(proof.observedAtUnixMs) ||
      proof.observedAtUnixMs < 0 ||
      !Number.isFinite(age) ||
      age < 0 ||
      age > 10000 ||
      typeof proof.workspace !== "string" ||
      !path.isAbsolute(proof.workspace) ||
      fs.realpathSync(proof.workspace) !== workspace ||
      !vscode.window.state.focused
    )
      throw Error("Invalid or stale externally verified window proof");
    const product = vscode.extensions.getExtension("costleya.openai-next-edit");
    if (!product?.isActive) throw Error("Active product extension required");
    const runner = require(entry);
    if (typeof runner.runSmoke !== "function") throw Error("Performance export unavailable");
    stop();
    await runner.runSmoke(vscode, {
      outputDir: run.outputDir,
      binary: run.recorderPath,
      windowId: proof.windowId,
    });
  });
  register("calibration", async () => calibration.run(vscode, guard, stop));
  register("queue", queue);
  register("checkpoint", checkpoint);
  context.subscriptions.push(
    vscode.commands.registerCommand("nextEditMatrix.dispose", () => serial(async () => stop())),
  );
};
export const deactivate = stop;
