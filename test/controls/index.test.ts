import { afterEach, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import type * as VSCode from "vscode";
import { ANTICIPATION_CONFIGURATION } from "../../src/anticipation";
import { apiKeyConfiguration } from "../../src/credentials";
import {
  CONTROL_COMMANDS,
  CONTROL_CONTRIBUTIONS,
  createVSCodeControlsHost,
  type VSCodeControlsApi,
  CONTROL_CONFIGURATION,
  createSuggestionControls,
  type ControlHost,
  type ControlStatus,
  type VSCodeControlsOptions,
} from "../../src/controls";

function fixture(overrides: Partial<ControlHost<string>> = {}) {
  let enabled = true;
  let until: number | undefined;
  let editor: string | undefined = "file.ts";
  let eligible = true;
  let excluded = false;
  let credentials = true;
  let choice: string | undefined;
  let configChanged = () => {};
  let editorChanged = () => {};
  const commands = new Map<string, () => unknown>();
  const statuses: ControlStatus[] = [];
  const menus: (readonly { label: string; action: string }[])[] = [];
  const disposed = vi.fn();
  const callbacks = { requestManual: vi.fn(), invalidate: vi.fn() };
  const host: ControlHost<string> = {
    getConfiguration: () => ({ enabled, exclusions: ["secret/**"] }),
    updateEnabled: async (value) => {
      enabled = value;
    },
    getSnoozeUntil: () => until,
    setSnoozeUntil: async (value) => {
      until = value;
    },
    getActiveEditor: () => editor,
    isEditorEligible: () => eligible,
    isExcluded: (_editor, patterns) => {
      expect(patterns).toEqual(["secret/**"]);
      return excluded;
    },
    hasCredentials: () => credentials,
    registerCommand: (id, handler) => {
      expect(commands.has(id)).toBe(false);
      commands.set(id, handler);
      return { dispose: disposed };
    },
    onConfigurationChanged: (handler) => {
      configChanged = handler;
      return { dispose: disposed };
    },
    onActiveEditorChanged: (handler) => {
      editorChanged = handler;
      return { dispose: disposed };
    },
    showMenu: async (items) => {
      menus.push(items);
      return choice;
    },
    setStatus: (status) => statuses.push(status),
    openSettings: vi.fn(),
    openLogs: vi.fn(),
    openSetup: vi.fn(),
  };
  Object.assign(host, overrides);
  const controls = createSuggestionControls(host, callbacks);
  return {
    host,
    controls,
    callbacks,
    commands,
    statuses,
    menus,
    disposed,
    run: async (id: string) => commands.get(id)!(),
    setChoice: (value: string | undefined) => {
      choice = value;
    },
    setEditor: (value: string | undefined) => {
      editor = value;
    },
    setEligible: (value: boolean) => {
      eligible = value;
    },
    setExcluded: (value: boolean) => {
      excluded = value;
    },
    setCredentials: (value: boolean) => {
      credentials = value;
    },
    getUntil: () => until,
    configChanged: () => configChanged(),
    editorChanged: () => editorChanged(),
  };
}
afterEach(() => vi.useRealTimers());

describe("suggestion controls", () => {
  it("registers each command once and gates manual and automatic requests", async () => {
    const f = fixture();
    expect([...f.commands.keys()].sort()).toEqual(Object.values(CONTROL_COMMANDS).sort());
    expect(f.controls.canRequest()).toBe(true);
    await f.run(CONTROL_COMMANDS.request);
    expect(f.callbacks.requestManual).toHaveBeenCalledWith("file.ts");
    for (const set of [
      () => f.setEditor(undefined),
      () => {
        f.setEditor("file.ts");
        f.setEligible(false);
      },
      () => {
        f.setEligible(true);
        f.setExcluded(true);
      },
      () => {
        f.setExcluded(false);
        f.setCredentials(false);
      },
    ]) {
      set();
      expect(f.controls.canRequest()).toBe(false);
      await f.run(CONTROL_COMMANDS.request);
    }
    expect(f.callbacks.requestManual).toHaveBeenCalledTimes(1);
    f.setCredentials(true);
    await f.run(CONTROL_COMMANDS.disable);
    expect(f.controls.canRequest()).toBe(false);
    expect(f.statuses.at(-1)?.state).toBe("paused");
    await f.run(CONTROL_COMMANDS.request);
    expect(f.callbacks.requestManual).toHaveBeenCalledTimes(1);
    await f.run(CONTROL_COMMANDS.enable);
    expect(f.controls.canRequest()).toBe(true);
    f.controls.dispose();
    expect(f.disposed).toHaveBeenCalledTimes(Object.keys(CONTROL_COMMANDS).length + 2);
  });

  it.each([
    ["15", 15],
    ["30", 30],
    ["60", 60],
    ["240", 240],
  ])("persists %s minute snooze and resumes on expiration", async (choice, minutes) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const f = fixture();
    f.setChoice(choice);
    await f.run(CONTROL_COMMANDS.snooze);
    expect(f.getUntil()).toBe(1_000_000 + minutes * 60_000);
    expect(f.controls.canRequest()).toBe(false);
    await f.run(CONTROL_COMMANDS.request);
    expect(f.callbacks.requestManual).not.toHaveBeenCalled();
    vi.advanceTimersByTime(minutes * 60_000);
    expect(f.controls.canRequest()).toBe(true);
    expect(f.statuses.at(-1)?.state).toBe("idle");
    f.controls.dispose();
  });

  it("resumes explicitly and ignores a dismissed snooze", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.run(CONTROL_COMMANDS.snooze);
    expect(f.getUntil()).toBeUndefined();
    f.setChoice("15");
    await f.run(CONTROL_COMMANDS.snooze);
    await f.run(CONTROL_COMMANDS.resume);
    expect(f.getUntil()).toBeUndefined();
    expect(f.controls.canRequest()).toBe(true);
    expect(f.callbacks.invalidate).toHaveBeenCalledTimes(2);
    f.controls.dispose();
  });

  it("settles status on completion, failure and invalidation and ignores stale completions", () => {
    const f = fixture();
    expect(f.statuses.at(-1)?.state).toBe("idle");
    const first = f.controls.requestStarted();
    expect(f.statuses.at(-1)?.state).toBe("loading");
    f.controls.requestFinished(first, true);
    expect(f.statuses.at(-1)?.state).toBe("error");
    const second = f.controls.requestStarted();
    f.controls.requestFinished(second);
    expect(f.statuses.at(-1)?.state).toBe("idle");
    const stale = f.controls.requestStarted();
    f.configChanged();
    f.controls.requestFinished(stale, true);
    expect(f.statuses.at(-1)?.state).toBe("idle");
    f.editorChanged();
    expect(f.callbacks.invalidate).toHaveBeenCalledTimes(2);
    f.controls.dispose();
    f.controls.requestFinished(stale);
  });

  it("offers actionable menu commands and opens selected destinations", async () => {
    const f = fixture();
    for (const [id, fn] of [
      [CONTROL_COMMANDS.settings, f.host.openSettings],
      [CONTROL_COMMANDS.logs, f.host.openLogs],
      [CONTROL_COMMANDS.setup, f.host.openSetup],
    ] as const) {
      f.setChoice(id);
      await f.run(CONTROL_COMMANDS.menu);
      expect(fn).toHaveBeenCalledOnce();
    }
    expect(f.menus[0]?.map((item) => item.action)).toEqual(
      expect.arrayContaining(
        Object.values(CONTROL_COMMANDS).filter(
          (id) => id !== CONTROL_COMMANDS.menu && id !== CONTROL_COMMANDS.enable,
        ),
      ),
    );
    f.controls.dispose();
  });

  it("offers setup when credentials are missing and gates disposed controls", () => {
    const f = fixture({ hasCredentials: () => false });
    expect(f.statuses.at(-1)).toMatchObject({ state: "error", command: CONTROL_COMMANDS.setup });
    expect(f.statuses.at(-1)?.tooltip).toContain("API key");
    f.controls.dispose();
    f.controls.dispose();
    f.controls.requestStarted();
    f.configChanged();
    expect(f.controls.canRequest()).toBe(false);
    f.controls.requestSuggestion();
    expect(f.callbacks.requestManual).not.toHaveBeenCalled();
  });

  it("ignores a menu selection that arrives after disposal", async () => {
    let resolve!: (value: string | undefined) => void;
    const pending = new Promise<string | undefined>((done) => {
      resolve = done;
    });
    const f = fixture({ showMenu: () => pending });
    const action = f.run(CONTROL_COMMANDS.menu);
    f.controls.dispose();
    resolve(CONTROL_COMMANDS.settings);
    await action;
    expect(f.host.openSettings).not.toHaveBeenCalled();
  });

  it("does not persist a snooze selected after disposal", async () => {
    let resolve!: (value: string | undefined) => void;
    const pending = new Promise<string | undefined>((done) => {
      resolve = done;
    });
    const persist = vi.fn(async () => {});
    const f = fixture({ showMenu: () => pending, setSnoozeUntil: persist });
    const action = f.run(CONTROL_COMMANDS.snooze);
    f.controls.dispose();
    resolve("15");
    await action;
    expect(persist).not.toHaveBeenCalled();
    expect(f.callbacks.invalidate).not.toHaveBeenCalled();
  });

  it("does not invalidate or render when persistence finishes after disposal", async () => {
    let resolve!: () => void;
    const pending = new Promise<void>((done) => {
      resolve = done;
    });
    const f = fixture({ setSnoozeUntil: () => pending });
    const action = f.run(CONTROL_COMMANDS.resume);
    f.controls.dispose();
    const count = f.statuses.length;
    resolve();
    await action;
    expect(f.callbacks.invalidate).not.toHaveBeenCalled();
    expect(f.statuses).toHaveLength(count);
  });

  it("offers enable in the menu when disabled and ignores retained commands after disposal", async () => {
    const f = fixture();
    await f.run(CONTROL_COMMANDS.disable);
    f.setChoice(undefined);
    await f.run(CONTROL_COMMANDS.menu);
    expect(f.menus.at(-1)?.map((item) => item.action)).toContain(CONTROL_COMMANDS.enable);
    const retained = f.commands.get(CONTROL_COMMANDS.enable)!;
    f.controls.dispose();
    await retained();
    expect(f.controls.canRequest()).toBe(false);
    expect(f.callbacks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("ignores snooze persistence completing after disposal", async () => {
    let resolve!: () => void;
    const pending = new Promise<void>((done) => {
      resolve = done;
    });
    const f = fixture({ setSnoozeUntil: () => pending });
    f.setChoice("15");
    const action = f.run(CONTROL_COMMANDS.snooze);
    await Promise.resolve();
    f.controls.dispose();
    const count = f.statuses.length;
    resolve();
    await action;
    expect(f.callbacks.invalidate).not.toHaveBeenCalled();
    expect(f.statuses).toHaveLength(count);
  });

  it("clears a live snooze timer on disposal", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.setChoice("15");
    await f.run(CONTROL_COMMANDS.snooze);
    expect(vi.getTimerCount()).toBe(1);
    f.controls.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses canonical anticipation and credential definitions in contributions", () => {
    const anticipation = ANTICIPATION_CONFIGURATION["openaiNextEdit.anticipation"];
    const credential = apiKeyConfiguration.properties["openaiNextEdit.apiKey"];
    expect(anticipation.default).toBe(false);
    expect(credential.scope).toBe("machine");
    for (const properties of [
      CONTROL_CONFIGURATION,
      CONTROL_CONTRIBUTIONS.configuration.properties,
    ]) {
      expect(properties["openaiNextEdit.anticipation"]).toBe(anticipation);
      expect(properties["openaiNextEdit.apiKey"]).toBe(credential);
    }
  });

  it("declares defaults and validation for behavioral settings", () => {
    expect(CONTROL_CONFIGURATION["openaiNextEdit.enabled"].default).toBe(true);
    expect(CONTROL_CONFIGURATION["openaiNextEdit.enabled"].scope).toBe("application");
    for (const key of [
      "contextBefore",
      "contextAfter",
      "relatedContext",
      "historyRecords",
      "historyCharacters",
      "requestTimeoutMs",
    ] as const) {
      const setting = CONTROL_CONFIGURATION[`openaiNextEdit.${key}`];
      expect(setting.type).toBe("integer");
      expect(setting.minimum).toBeGreaterThanOrEqual(0);
      expect(setting.description.length).toBeGreaterThan(0);
    }
    expect(CONTROL_CONFIGURATION["openaiNextEdit.requestTimeoutMs"].minimum).toBe(1);
    expect(CONTROL_CONFIGURATION["openaiNextEdit.exclusions"].items.type).toBe("string");
  });
});

describe("VS Code controls adapter", () => {
  it("accepts a VS Code status bar item", () => {
    expectTypeOf<typeof VSCode>().toMatchTypeOf<VSCodeControlsOptions["vscode"]>();
    expectTypeOf<VSCode.StatusBarItem>().toMatchTypeOf<VSCodeControlsOptions["status"]>();
    expectTypeOf<VSCode.Memento>().toMatchTypeOf<VSCodeControlsOptions["workspaceState"]>();
    expectTypeOf<VSCode.OutputChannel>().toMatchTypeOf<VSCodeControlsOptions["logs"]>();
  });
  it("wires persisted state, credentials, configuration events and actions", async () => {
    const values: Record<string, unknown> = { apiKey: "  " };
    const update = vi.fn(async (key: string, value: unknown) => {
      values[key] = value;
    });
    const state = new Map<string, unknown>();
    let changed: (event: { affectsConfiguration(section: string): boolean }) => void = () => {};
    const executeCommand = vi.fn();
    const disposable = { dispose: vi.fn() };
    const editor = {} as VSCode.TextEditor;
    const vscode = {
      workspace: {
        getConfiguration: (section: string) => {
          expect(section).toBe("openaiNextEdit");
          return { get: <T>(key: string, fallback: T) => (values[key] ?? fallback) as T, update };
        },
        onDidChangeConfiguration: (listener: typeof changed) => {
          changed = listener;
          return disposable;
        },
      },
      window: {
        activeTextEditor: editor,
        onDidChangeActiveTextEditor: () => disposable,
        showQuickPick: async (items: readonly { label: string; action: string }[]) => items[0],
      },
      commands: { registerCommand: () => disposable, executeCommand },
    } as unknown as VSCodeControlsApi;
    const environment: { OPENAI_API_KEY?: string } = {};
    const status = { text: "", tooltip: "", command: "", show: vi.fn() };
    const logs = { show: vi.fn() };
    const host = createVSCodeControlsHost({
      vscode,
      environment,
      status,
      logs,
      workspaceState: {
        get: <T>(key: string) => state.get(key) as T | undefined,
        update: async (key, value) => {
          state.set(key, value);
        },
      } as VSCodeControlsOptions["workspaceState"],
      isEditorEligible: () => true,
      isExcluded: () => false,
    });
    expect(host.getActiveEditor()).toBe(editor);
    expect(host.isEditorEligible(editor)).toBe(true);
    expect(host.isExcluded(editor, [])).toBe(false);
    expect(host.registerCommand("test", () => {})).toBe(disposable);
    expect(host.onActiveEditorChanged(() => {})).toBe(disposable);
    expect(host.getConfiguration()).toEqual({ enabled: true, exclusions: [] });
    expect(host.hasCredentials()).toBe(false);
    values.apiKey = 123;
    expect(host.hasCredentials()).toBe(false);
    values.enabled = "true";
    expect(host.getConfiguration().enabled).toBe(false);
    values.enabled = true;
    values.exclusions = ["valid", 123];
    expect(host.getConfiguration().enabled).toBe(false);
    values.exclusions = "invalid";
    expect(host.getConfiguration().enabled).toBe(false);
    values.exclusions = [];
    environment.OPENAI_API_KEY = " env-key ";
    expect(host.hasCredentials()).toBe(true);
    environment.OPENAI_API_KEY = " ";
    values.apiKey = " configured ";
    expect(host.hasCredentials()).toBe(true);
    await host.updateEnabled(false);
    expect(update).toHaveBeenCalledWith("enabled", false, true);
    await host.setSnoozeUntil(1234);
    expect(host.getSnoozeUntil()).toBe(1234);
    const listener = vi.fn();
    host.onConfigurationChanged(listener);
    changed({ affectsConfiguration: () => false });
    expect(listener).not.toHaveBeenCalled();
    changed({ affectsConfiguration: (section) => section === "openaiNextEdit" });
    expect(listener).toHaveBeenCalledOnce();
    expect(await host.showMenu([{ label: "Settings", action: "settings" }])).toBe("settings");
    host.setStatus({ state: "idle", text: "ready", tooltip: "ready tip", command: "menu" });
    expect(status).toMatchObject({ text: "ready", tooltip: "ready tip", command: "menu" });
    expect(status.show).toHaveBeenCalledOnce();
    host.openSettings();
    host.openSetup();
    host.openLogs();
    expect(executeCommand).toHaveBeenCalledWith("workbench.action.openSettings", "openaiNextEdit");
    expect(executeCommand).toHaveBeenCalledWith(
      "workbench.action.openSettings",
      "openaiNextEdit.apiKey",
    );
    expect(logs.show).toHaveBeenCalledOnce();
    expect(CONTROL_CONTRIBUTIONS.commands.map(({ command }) => command).sort()).toEqual(
      Object.values(CONTROL_COMMANDS).sort(),
    );
  });
});
