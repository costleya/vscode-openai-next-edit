import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

const vscodeMock = vi.hoisted(() => ({}));
vi.mock("vscode", () => vscodeMock);
import { activate } from "../fixtures/editor/extension";

async function fixture(
  workspace: string | undefined,
  action: (
    command: () => Promise<void>,
    lookup: ReturnType<typeof vi.fn>,
    update: ReturnType<typeof vi.fn>,
  ) => Promise<void>,
  options: { globalOptIn?: unknown; workspaceOptIn?: unknown; anticipation?: unknown } = {},
) {
  const lookup = vi.fn().mockReturnValue(undefined);
  const update = vi.fn();
  let command: (() => Promise<void>) | undefined;
  const vscode = {
    workspace: {
      workspaceFolders: workspace ? [{ uri: { fsPath: workspace } }] : undefined,
      getConfiguration: (section: string) => ({
        inspect: () => ({
          globalValue:
            options.globalOptIn === undefined && options.workspaceOptIn === undefined
              ? true
              : options.globalOptIn,
          workspaceValue: options.workspaceOptIn,
        }),
        get: () => (section === "openaiNextEdit" ? (options.anticipation ?? false) : undefined),
        update,
      }),
    },
    extensions: { getExtension: lookup },
    commands: {
      registerCommand: (id: string, handler: () => Promise<void>) => {
        expect(id).toBe("nextEditEditorFixture.run");
        command = handler;
        return { dispose() {} };
      },
    },
  };
  Object.assign(vscodeMock, vscode);
  const subscriptions: unknown[] = [];
  activate({ subscriptions } as unknown as import("vscode").ExtensionContext);
  expect(subscriptions).toHaveLength(1);
  expect(command).toBeDefined();
  await action(command!, lookup, update);
}

describe("installed editor fixture workspace guard", () => {
  it("rejects a missing workspace before product lookup", async () => {
    await fixture(undefined, async (run, lookup) => {
      await expect(run()).rejects.toThrow("disposable fixture workspace");
      expect(lookup).not.toHaveBeenCalled();
    });
  });

  it.each(["missing", "wrong"] as const)(
    "rejects a %s marker without touching existing files",
    async (marker) => {
      const workspace = mkdtempSync(join(tmpdir(), "next-edit-guard-"));
      try {
        writeFileSync(join(workspace, "receipt.json"), "existing receipt");
        writeFileSync(join(workspace, "fixture.ts"), "existing source");
        if (marker === "wrong")
          writeFileSync(join(workspace, ".next-edit-fixture"), "wrong workspace");
        const before = readdirSync(workspace).sort();
        await fixture(workspace, async (run, lookup) => {
          await expect(run()).rejects.toThrow();
          expect(lookup).not.toHaveBeenCalled();
        });
        expect(readdirSync(workspace).sort()).toEqual(before);
        expect(readFileSync(join(workspace, "receipt.json"), "utf8")).toBe("existing receipt");
        expect(readFileSync(join(workspace, "fixture.ts"), "utf8")).toBe("existing source");
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  );

  it("records a failed receipt only after the prepared workspace passes the guard", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "next-edit-guard-"));
    try {
      writeFileSync(join(workspace, ".next-edit-fixture"), "controlled-editor-fixture-v1");
      await fixture(workspace, async (run, lookup) => {
        await expect(run()).rejects.toThrow("packaged target must be installed");
        expect(lookup).toHaveBeenCalledExactlyOnceWith("costleya.openai-next-edit");
      });
      expect(JSON.parse(readFileSync(join(workspace, "receipt.json"), "utf8"))).toMatchObject({
        status: "failed",
        error: expect.stringContaining("packaged target must be installed"),
      });
      expect(readdirSync(workspace).sort()).toEqual([".next-edit-fixture", "receipt.json"]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it.each([
    ["missing profile opt-in", { globalOptIn: false }],
    ["workspace-only opt-in", { workspaceOptIn: true }],
    ["enabled anticipation", { globalOptIn: true, anticipation: true }],
  ])("rejects %s before activation, writes or environment changes", async (_name, options) => {
    const workspace = mkdtempSync(join(tmpdir(), "next-edit-guard-"));
    const previous = process.env.OPENAI_API_KEY;
    try {
      writeFileSync(join(workspace, ".next-edit-fixture"), "controlled-editor-fixture-v1");
      writeFileSync(join(workspace, "receipt.json"), "existing receipt");
      process.env.OPENAI_API_KEY = "original-secret";
      await fixture(
        workspace,
        async (run, lookup, update) => {
          await expect(run()).rejects.toThrow();
          expect(lookup).not.toHaveBeenCalled();
          expect(update).not.toHaveBeenCalled();
          expect(process.env.OPENAI_API_KEY).toBe("original-secret");
        },
        options,
      );
      expect(readFileSync(join(workspace, "receipt.json"), "utf8")).toBe("existing receipt");
      expect(readdirSync(workspace).sort()).toEqual([".next-edit-fixture", "receipt.json"]);
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it.each([undefined, "existing-secret"])(
    "restores original environment key %s after fixture failure without updating settings",
    async (initial) => {
      const workspace = mkdtempSync(join(tmpdir(), "next-edit-guard-"));
      const previous = process.env.OPENAI_API_KEY;
      try {
        writeFileSync(join(workspace, ".next-edit-fixture"), "controlled-editor-fixture-v1");
        if (initial === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = initial;
        await fixture(workspace, async (run, lookup, update) => {
          lookup.mockImplementation(() => {
            expect(process.env.OPENAI_API_KEY).toBe("fixture-only-no-network");
            return undefined;
          });
          await expect(run()).rejects.toThrow("packaged target must be installed");
          expect(process.env.OPENAI_API_KEY).toBe(initial);
          expect(update).not.toHaveBeenCalled();
        });
      } finally {
        if (previous === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = previous;
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  );

  it("preserves a concurrent external environment change", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "next-edit-guard-"));
    const previous = process.env.OPENAI_API_KEY;
    try {
      writeFileSync(join(workspace, ".next-edit-fixture"), "controlled-editor-fixture-v1");
      process.env.OPENAI_API_KEY = "before";
      await fixture(workspace, async (run, lookup, update) => {
        lookup.mockImplementation(() => {
          process.env.OPENAI_API_KEY = "external-change";
          return undefined;
        });
        await expect(run()).rejects.toThrow("packaged target must be installed");
        expect(process.env.OPENAI_API_KEY).toBe("external-change");
        expect(update).not.toHaveBeenCalled();
      });
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent invocations and permits another run after failure", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "next-edit-guard-"));
    try {
      writeFileSync(join(workspace, ".next-edit-fixture"), "controlled-editor-fixture-v1");
      await fixture(workspace, async (run, lookup, update) => {
        let release!: () => void;
        let entered!: () => void;
        const activation = new Promise<void>((done) => {
          release = done;
        });
        const started = new Promise<void>((done) => {
          entered = done;
        });
        lookup.mockImplementation(() => {
          entered();
          return { activate: () => activation, isActive: false };
        });
        const first = run(),
          second = run();
        try {
          expect(second).toBe(first);
          await started;
          expect(lookup).toHaveBeenCalledOnce();
          release();
          await expect(first).rejects.toThrow();
          await expect(run()).rejects.toThrow();
          expect(lookup).toHaveBeenCalledTimes(2);
          expect(update).not.toHaveBeenCalled();
        } finally {
          release();
          await first.catch(() => {});
        }
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
