import { ANTICIPATION_CONFIGURATION } from "../anticipation";
import { apiKeyConfiguration } from "../credentials";
import type * as vscode from "vscode";

// Node clamps larger delays to 1 ms, so long waits must be scheduled in chunks.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Contributions for the extension manifest. Register each command exactly once. */
export const CONTROL_COMMANDS = {
  request: "openaiNextEdit.requestSuggestion",
  menu: "openaiNextEdit.menu",
  enable: "openaiNextEdit.enable",
  disable: "openaiNextEdit.disable",
  snooze: "openaiNextEdit.snooze",
  resume: "openaiNextEdit.resume",
  settings: "openaiNextEdit.settings",
  logs: "openaiNextEdit.logs",
  setup: "openaiNextEdit.setup",
} as const;

export const CONTROL_CONFIGURATION = {
  "openaiNextEdit.enabled": {
    type: "boolean",
    default: true,
    scope: "application",
    description: "Enable next-edit suggestions.",
  },
  ...apiKeyConfiguration.properties,
  "openaiNextEdit.contextBefore": {
    type: "integer",
    default: 24000,
    minimum: 0,
    description: "Maximum characters before the cursor to include in context.",
  },
  "openaiNextEdit.contextAfter": {
    type: "integer",
    default: 8000,
    minimum: 0,
    description: "Maximum characters after the cursor to include in context.",
  },
  "openaiNextEdit.relatedContext": {
    type: "integer",
    default: 5,
    minimum: 0,
    maximum: 5,
    description: "Maximum number of related files to include in context.",
  },
  "openaiNextEdit.historyRecords": {
    type: "integer",
    default: 15,
    minimum: 0,
    description: "Maximum recent edit records to include.",
  },
  "openaiNextEdit.historyCharacters": {
    type: "integer",
    default: 12000,
    minimum: 0,
    description: "Maximum characters of recent edit history to include.",
  },
  "openaiNextEdit.requestTimeoutMs": {
    type: "integer",
    default: 30000,
    minimum: 1,
    maximum: 2147483647,
    description: "Request timeout in milliseconds.",
  },
  "openaiNextEdit.exclusions": {
    type: "array",
    items: { type: "string" },
    default: [],
    scope: "application",
    description: "Workspace-relative glob patterns excluded from suggestions and context.",
  },
  ...ANTICIPATION_CONFIGURATION,
  "openaiNextEdit.contextExitDelayMs": {
    type: "integer",
    default: 1500,
    minimum: 0,
    maximum: 2147483647,
    description: "Delay in milliseconds before retriggering after leaving suggestion context.",
  },
  "openaiNextEdit.retriggerOnContextExit": {
    type: "boolean",
    default: false,
    description:
      "Request another suggestion when the cursor leaves the current suggestion context.",
  },
} as const;

export interface ControlConfiguration {
  enabled: boolean;
  exclusions: readonly string[];
}
export type ControlStatus = {
  state: "idle" | "loading" | "paused" | "error";
  text: string;
  tooltip: string;
  command: string;
};
export interface Disposable {
  dispose(): void;
}
export interface MenuItem {
  label: string;
  action: string;
}
export interface ControlHost<Editor> {
  getConfiguration(): ControlConfiguration;
  updateEnabled(value: boolean): PromiseLike<void>;
  getSnoozeUntil(): number | undefined;
  setSnoozeUntil(value: number | undefined): PromiseLike<void>;
  getActiveEditor(): Editor | undefined;
  isEditorEligible(editor: Editor): boolean;
  isExcluded(editor: Editor, patterns: readonly string[]): boolean;
  hasCredentials(): boolean;
  registerCommand(id: string, handler: () => unknown): Disposable;
  onConfigurationChanged(handler: () => void): Disposable;
  onActiveEditorChanged(handler: () => void): Disposable;
  showMenu(items: readonly MenuItem[]): PromiseLike<string | undefined>;
  setStatus(status: ControlStatus): void;
  openSettings(): unknown;
  openLogs(): unknown;
  openSetup(): unknown;
  now?(): number;
}
export interface ControlCallbacks<Editor> {
  requestManual(editor: Editor): unknown;
  /** Cancel pending work and clear any preview. */
  invalidate(): void;
}

/** Both manual and automatic requests must call canRequest before dispatching.
 * Pass the token returned by requestStarted to requestFinished, including on cancellation. */
export function createSuggestionControls<Editor>(
  host: ControlHost<Editor>,
  callbacks: ControlCallbacks<Editor>,
) {
  let generation = 0;
  let loading = false;
  let error = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const now = () => host.now?.() ?? Date.now();
  const paused = () => !host.getConfiguration().enabled || (host.getSnoozeUntil() ?? 0) > now();
  const render = () => {
    const needsSetup = !host.hasCredentials();
    const state = paused()
      ? "paused"
      : loading
        ? "loading"
        : error || needsSetup
          ? "error"
          : "idle";
    const messages = {
      idle: ["$(sparkle) OpenAI Next Edit", "Suggestions ready"],
      loading: ["$(sync~spin) OpenAI Next Edit", "Requesting suggestion"],
      paused: ["$(debug-pause) OpenAI Next Edit", "Suggestions paused"],
      error: [
        "$(warning) OpenAI Next Edit",
        "Suggestion failed; open the menu for logs or settings",
      ],
    } as const;
    host.setStatus({
      state,
      text: messages[state][0],
      tooltip:
        state === "error" && needsSetup
          ? "OpenAI API key required; open setup"
          : messages[state][1],
      command: state === "error" && needsSetup ? CONTROL_COMMANDS.setup : CONTROL_COMMANDS.menu,
    });
  };
  const invalidate = () => {
    if (disposed) return;
    generation++;
    loading = false;
    error = false;
    callbacks.invalidate();
    render();
  };
  const schedule = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const remaining = (host.getSnoozeUntil() ?? 0) - now();
    if (remaining > 0)
      timer = setTimeout(
        () => {
          timer = undefined;
          schedule();
          render();
        },
        Math.min(remaining, MAX_TIMER_DELAY_MS),
      );
  };
  const canRequest = (editor = host.getActiveEditor()) =>
    !disposed &&
    !!editor &&
    !paused() &&
    host.isEditorEligible(editor) &&
    !host.isExcluded(editor, host.getConfiguration().exclusions) &&
    host.hasCredentials();
  const requestSuggestion = () => {
    const editor = host.getActiveEditor();
    if (editor && canRequest(editor)) return callbacks.requestManual(editor);
  };
  const snooze = async () => {
    const choice = await host.showMenu([
      { label: "15 minutes", action: "15" },
      { label: "30 minutes", action: "30" },
      { label: "1 hour", action: "60" },
      { label: "4 hours", action: "240" },
    ]);
    if (disposed || (choice !== "15" && choice !== "30" && choice !== "60" && choice !== "240"))
      return;
    await host.setSnoozeUntil(now() + Number(choice) * 60_000);
    if (disposed) return;
    invalidate();
    schedule();
  };
  const resume = async () => {
    await host.setSnoozeUntil(undefined);
    if (disposed) return;
    invalidate();
    schedule();
  };
  const isAction = (
    value: string,
  ): value is (typeof CONTROL_COMMANDS)[keyof typeof CONTROL_COMMANDS] =>
    Object.hasOwn(actions, value);
  const menu = async () => {
    const enabled = host.getConfiguration().enabled;
    const selected = await host.showMenu([
      { label: "Request Suggestion", action: CONTROL_COMMANDS.request },
      {
        label: enabled ? "Disable Suggestions" : "Enable Suggestions",
        action: enabled ? CONTROL_COMMANDS.disable : CONTROL_COMMANDS.enable,
      },
      { label: "Snooze Suggestions", action: CONTROL_COMMANDS.snooze },
      { label: "Resume Suggestions", action: CONTROL_COMMANDS.resume },
      { label: "Setup", action: CONTROL_COMMANDS.setup },
      { label: "Settings", action: CONTROL_COMMANDS.settings },
      { label: "Show Logs", action: CONTROL_COMMANDS.logs },
    ]);
    if (!disposed && selected && isAction(selected)) await actions[selected]();
  };
  const actions: Record<(typeof CONTROL_COMMANDS)[keyof typeof CONTROL_COMMANDS], () => unknown> = {
    [CONTROL_COMMANDS.request]: requestSuggestion,
    [CONTROL_COMMANDS.menu]: menu,
    [CONTROL_COMMANDS.enable]: async () => {
      await host.updateEnabled(true);
      invalidate();
    },
    [CONTROL_COMMANDS.disable]: async () => {
      await host.updateEnabled(false);
      invalidate();
    },
    [CONTROL_COMMANDS.snooze]: snooze,
    [CONTROL_COMMANDS.resume]: resume,
    [CONTROL_COMMANDS.settings]: () => host.openSettings(),
    [CONTROL_COMMANDS.logs]: () => host.openLogs(),
    [CONTROL_COMMANDS.setup]: () => host.openSetup(),
  };
  const subscriptions = Object.entries(actions).map(([id, action]) =>
    host.registerCommand(id, () => {
      if (!disposed) return action();
    }),
  );
  subscriptions.push(
    host.onConfigurationChanged(invalidate),
    host.onActiveEditorChanged(invalidate),
  );
  schedule();
  render();
  return {
    canRequest,
    requestSuggestion,
    requestStarted() {
      if (disposed) return generation;
      const token = ++generation;
      loading = true;
      error = false;
      render();
      return token;
    },
    requestFinished(token: number, failed = false) {
      if (token !== generation || disposed) return;
      generation++;
      loading = false;
      error = failed;
      render();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      if (timer !== undefined) clearTimeout(timer);
      subscriptions.forEach((item) => item.dispose());
    },
  };
}

/** Manifest-ready command and menu contributions. */
export const CONTROL_CONTRIBUTIONS = {
  commands: [
    { command: CONTROL_COMMANDS.request, title: "OpenAI Next Edit: Request Suggestion" },
    { command: CONTROL_COMMANDS.menu, title: "OpenAI Next Edit: Controls" },
    { command: CONTROL_COMMANDS.enable, title: "OpenAI Next Edit: Enable Suggestions" },
    { command: CONTROL_COMMANDS.disable, title: "OpenAI Next Edit: Disable Suggestions" },
    { command: CONTROL_COMMANDS.snooze, title: "OpenAI Next Edit: Snooze Suggestions" },
    { command: CONTROL_COMMANDS.resume, title: "OpenAI Next Edit: Resume Suggestions" },
    { command: CONTROL_COMMANDS.settings, title: "OpenAI Next Edit: Open Settings" },
    { command: CONTROL_COMMANDS.logs, title: "OpenAI Next Edit: Show Logs" },
    { command: CONTROL_COMMANDS.setup, title: "OpenAI Next Edit: Setup" },
  ],
  menus: { "editor/context": [{ command: CONTROL_COMMANDS.request, group: "navigation" }] },
  configuration: { title: "OpenAI Next Edit", properties: CONTROL_CONFIGURATION },
} as const;

/** VS Code surface required by the adapter. */
export interface VSCodeControlsApi {
  workspace: Pick<typeof vscode.workspace, "getConfiguration" | "onDidChangeConfiguration">;
  window: Pick<
    typeof vscode.window,
    "activeTextEditor" | "onDidChangeActiveTextEditor" | "showQuickPick"
  >;
  commands: Pick<typeof vscode.commands, "registerCommand" | "executeCommand">;
}
export interface VSCodeControlsOptions {
  vscode: VSCodeControlsApi;
  /** Snooze is persisted per workspace. */
  workspaceState: Pick<vscode.Memento, "get" | "update">;
  status: Pick<vscode.StatusBarItem, "text" | "tooltip" | "command" | "show">;
  logs: Pick<vscode.OutputChannel, "show">;
  isEditorEligible(editor: vscode.TextEditor): boolean;
  isExcluded(editor: vscode.TextEditor, patterns: readonly string[]): boolean;
  /** Environment inherited by the extension host. */
  environment: { OPENAI_API_KEY?: string };
}
export function createVSCodeControlsHost(
  options: VSCodeControlsOptions,
): ControlHost<vscode.TextEditor> {
  const { vscode } = options;
  const configuration = () => vscode.workspace.getConfiguration("openaiNextEdit");
  return {
    getConfiguration: () => {
      const enabled = configuration().get<unknown>("enabled", true);
      const exclusions = configuration().get<unknown>("exclusions", []);
      const validExclusions =
        Array.isArray(exclusions) && exclusions.every((item) => typeof item === "string");
      return {
        enabled: enabled === true && validExclusions,
        exclusions: validExclusions ? exclusions : [],
      };
    },
    updateEnabled: (value) => configuration().update("enabled", value, true),
    getSnoozeUntil: () => options.workspaceState.get<number>("openaiNextEdit.snoozeUntil"),
    setSnoozeUntil: (value) => options.workspaceState.update("openaiNextEdit.snoozeUntil", value),
    getActiveEditor: () => vscode.window.activeTextEditor,
    isEditorEligible: options.isEditorEligible,
    isExcluded: options.isExcluded,
    hasCredentials: () => {
      const key = configuration().get<unknown>("apiKey", "");
      return !!(
        (typeof key === "string" && key.trim()) ||
        options.environment.OPENAI_API_KEY?.trim()
      );
    },
    registerCommand: (id, handler) => vscode.commands.registerCommand(id, handler),
    onConfigurationChanged: (handler) =>
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("openaiNextEdit")) handler();
      }),
    onActiveEditorChanged: (handler) => vscode.window.onDidChangeActiveTextEditor(handler),
    showMenu: async (items) => (await vscode.window.showQuickPick(items))?.action,
    setStatus: (status) => {
      options.status.text = status.text;
      options.status.tooltip = status.tooltip;
      options.status.command = status.command;
      options.status.show();
    },
    openSettings: () =>
      vscode.commands.executeCommand("workbench.action.openSettings", "openaiNextEdit"),
    openLogs: () => options.logs.show(),
    openSetup: () =>
      vscode.commands.executeCommand("workbench.action.openSettings", "openaiNextEdit.apiKey"),
  };
}
