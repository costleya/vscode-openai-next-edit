import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vite-plus/test";
import { ANTICIPATION_CONFIGURATION } from "../../src/anticipation";
import {
  apiKeyConfiguration,
  createCredentialProvider,
  createVSCodeCredentialProvider,
} from "../../src/credentials/index";
import { createTestFaker } from "../fixtures/faker";

function harness(globalValue: unknown = undefined, environmentValue: unknown = undefined) {
  let setting = globalValue;
  let environment = environmentValue;
  let change = () => {};
  const unsubscribe = vi.fn();
  const invalidate = vi.fn();
  const provider = createCredentialProvider({
    readGlobalApiKey: () => setting,
    readEnvironmentApiKey: () => environment,
    onDidChangeConfiguration: (listener) => {
      change = listener;
      return { dispose: unsubscribe };
    },
    invalidate,
  });
  return {
    provider,
    invalidate,
    unsubscribe,
    setSetting(value: unknown) {
      setting = value;
      change();
    },
    setEnvironment(value: unknown) {
      environment = value;
    },
  };
}

describe("credential provider", () => {
  const faker = createTestFaker("credentials setting and environment precedence");
  const settingKey = `setting-${faker.string.alphanumeric(24)}`;
  const environmentKey = `environment-${faker.string.alphanumeric(24)}`;
  it.each([
    ["explicit setting", `  ${settingKey}  `, environmentKey, settingKey],
    ["unset setting", undefined, environmentKey, environmentKey],
    ["blank setting", "  ", environmentKey, environmentKey],
  ])("uses the %s", (_label, setting, environment, expected) => {
    const { provider } = harness(setting, environment);
    expect(provider.acquire()).toEqual({ apiKey: expected, revision: expect.any(String) });
    expect(provider.getStatus().state).toBe("ready");
  });

  it.each([undefined, "", "  "])(
    "reports missing credentials without interrupting acquisition (%s)",
    (value) => {
      const { provider } = harness(value, value);
      expect(provider.acquire()).toBeUndefined();
      expect(provider.acquire()).toBeUndefined();
      expect(provider.getStatus()).toMatchObject({ state: "missing" });
      expect(provider.getStatus().message).toMatch(/api.?key|credential/i);
    },
  );

  it.each([123, {}, "secret\nvalue", "secret value", "secret\u0000value"])(
    "rejects invalid explicit values without falling back or exposing them",
    (value) => {
      const { provider } = harness(value, environmentKey);
      expect(provider.acquire()).toBeUndefined();
      expect(provider.getStatus().state).toBe("failed");
      expect(provider.getStatus().message).not.toContain(String(value));
      expect(provider.getStatus().message).not.toContain(environmentKey);
    },
  );

  it.each([42, "bad\nkey"])("rejects malformed environment credentials", (value) => {
    const { provider } = harness(undefined, value);
    expect(provider.acquire()).toBeUndefined();
    expect(provider.getStatus().state).toBe("failed");
    expect(provider.getStatus().message).not.toContain(String(value));
  });

  it("invalidates old work before publishing or acquiring a changed credential", () => {
    const localFaker = createTestFaker("credentials invalidation and rotation");
    const oldKey = `old-${localFaker.string.alphanumeric(24)}`;
    const newKey = `new-${localFaker.string.alphanumeric(24)}`;
    const h = harness(oldKey, environmentKey);
    const events: string[] = [];
    h.invalidate.mockImplementation(() => events.push("invalidate"));
    h.provider.onDidChange(() => events.push(`change:${h.provider.acquire()?.apiKey}`));
    const old = h.provider.acquire()!;
    h.setSetting(newKey);
    expect(events).toEqual(["invalidate", `change:${newKey}`]);
    const updated = h.provider.acquire()!;
    expect(updated).toEqual({ apiKey: newKey, revision: expect.any(String) });
    expect(updated.revision).not.toBe(old.revision);
    h.setSetting("");
    const fallback = h.provider.acquire()!;
    expect(fallback).toEqual({ apiKey: environmentKey, revision: expect.any(String) });
    expect(fallback.revision).not.toBe(updated.revision);
    expect(h.invalidate).toHaveBeenCalledTimes(2);
  });

  it("invalidates even when a setting change retains the effective credential", () => {
    const h = harness("", environmentKey);
    const first = h.provider.acquire()!;
    h.setSetting(environmentKey);
    expect(h.invalidate).toHaveBeenCalledOnce();
    const current = h.provider.acquire()!;
    expect(current).toEqual({ apiKey: environmentKey, revision: expect.any(String) });
    expect(current.revision).not.toBe(first.revision);
  });

  it("fails closed when credential reads or invalidation fail", () => {
    let change = () => {};
    const invalidate = vi.fn();
    const provider = createCredentialProvider({
      readGlobalApiKey: () => {
        throw new Error("secret in error");
      },
      readEnvironmentApiKey: () => "env-key",
      onDidChangeConfiguration: (listener) => {
        change = listener;
        return { dispose() {} };
      },
      invalidate,
    });
    expect(provider.acquire()).toBeUndefined();
    expect(provider.getStatus().state).toBe("failed");
    expect(provider.getStatus().message).not.toContain("secret in error");
    invalidate.mockImplementation(() => {
      throw new Error("secret in error");
    });
    change();
    expect(provider.acquire()).toBeUndefined();
    expect(provider.getStatus().state).toBe("failed");
    provider.dispose();
  });

  it("fails closed if configuration subscription cannot be registered", () => {
    const provider = createCredentialProvider({
      readGlobalApiKey: () => "private-key",
      readEnvironmentApiKey: () => undefined,
      onDidChangeConfiguration: () => {
        throw new Error("private-key");
      },
      invalidate: () => {},
    });
    expect(provider.acquire()).toBeUndefined();
    expect(provider.getStatus().state).toBe("failed");
    expect(provider.getStatus().message).not.toContain("private-key");
    provider.dispose();
  });

  it("does not revive credentials when invalidation disposes the provider", () => {
    let change = () => {};
    let disposeDuringInvalidation = false;
    const provider = createCredentialProvider({
      readGlobalApiKey: () => "key",
      readEnvironmentApiKey: () => undefined,
      onDidChangeConfiguration: (listener) => {
        change = listener;
        return { dispose() {} };
      },
      invalidate: () => {
        if (disposeDuringInvalidation) provider.dispose();
      },
    });
    disposeDuringInvalidation = true;
    change();
    expect(provider.getStatus().state).toBe("failed");
    expect(provider.acquire()).toBeUndefined();
  });

  it("fails closed if an outer invalidation fails after a nested setting change", () => {
    let change = () => {};
    let setting = "old-key";
    let calls = 0;
    const observed: unknown[] = [];
    const provider = createCredentialProvider({
      readGlobalApiKey: () => setting,
      readEnvironmentApiKey: () => undefined,
      onDidChangeConfiguration: (listener) => {
        change = listener;
        return { dispose() {} };
      },
      invalidate: () => {
        calls++;
        observed.push(provider.acquire());
        if (calls === 1) {
          setting = "nested-key";
          change();
          observed.push(provider.acquire());
          throw new Error("private failure");
        }
      },
    });
    change();
    expect(observed).toEqual([undefined, undefined, undefined]);
    expect(provider.acquire()).toBeUndefined();
    expect(provider.getStatus().state).toBe("failed");
    expect(provider.getStatus().message).not.toContain("private failure");
  });

  it("publishes the latest credential only after nested invalidations finish", () => {
    let change = () => {};
    let setting = "old-key";
    let calls = 0;
    const observed: unknown[] = [];
    const provider = createCredentialProvider({
      readGlobalApiKey: () => setting,
      readEnvironmentApiKey: () => undefined,
      onDidChangeConfiguration: (listener) => {
        change = listener;
        return { dispose() {} };
      },
      invalidate: () => {
        calls++;
        observed.push(provider.acquire());
        if (calls === 1) {
          setting = "latest-key";
          change();
          observed.push(provider.acquire());
        }
      },
    });
    change();
    expect(observed).toEqual([undefined, undefined, undefined]);
    expect(provider.acquire()).toEqual({ apiKey: "latest-key", revision: expect.any(String) });
  });

  it.each([false, true])(
    "keeps disposal final when a credential read reenters disposal (throws: %s)",
    (throws) => {
      let change = () => {};
      let disposeDuringRead = false;
      const provider = createCredentialProvider({
        readGlobalApiKey: () => {
          if (disposeDuringRead) {
            provider.dispose();
            if (throws) throw new Error("private read error");
          }
          return "key";
        },
        readEnvironmentApiKey: () => undefined,
        onDidChangeConfiguration: (listener) => {
          change = listener;
          return { dispose() {} };
        },
        invalidate: () => {},
      });
      disposeDuringRead = true;
      change();
      expect(provider.getStatus().state).toBe("failed");
      expect(provider.acquire()).toBeUndefined();
    },
  );

  it.each([false, true])(
    "discards a credential read superseded by another setting change (throws: %s)",
    (throws) => {
      let change = () => {};
      let triggerNested = false;
      let setting = "old-key";
      const provider = createCredentialProvider({
        readGlobalApiKey: () => {
          if (triggerNested) {
            triggerNested = false;
            setting = "new-key";
            change();
            if (throws) throw new Error("private read error");
            return "stale-key";
          }
          return setting;
        },
        readEnvironmentApiKey: () => undefined,
        onDidChangeConfiguration: (listener) => {
          change = listener;
          return { dispose() {} };
        },
        invalidate: () => {},
      });
      triggerNested = true;
      change();
      expect(provider.acquire()).toEqual({ apiKey: "new-key", revision: expect.any(String) });
      expect(provider.getStatus().state).toBe("ready");
    },
  );

  it("deduplicates rejected credentials and ignores stale authentication failures", () => {
    const localFaker = createTestFaker("credentials stale authentication failure");
    const oldKey = `old-${localFaker.string.alphanumeric(24)}`;
    const newKey = `new-${localFaker.string.alphanumeric(24)}`;
    const h = harness(oldKey);
    const listener = vi.fn();
    h.provider.onDidChange(listener);
    const old = h.provider.acquire()!;
    h.provider.reportAuthenticationFailure(old.revision);
    h.provider.reportAuthenticationFailure(old.revision);
    expect(h.provider.getStatus().state).toBe("failed");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.provider.getStatus())).not.toContain(oldKey);
    h.setSetting(newKey);
    const current = h.provider.acquire()!;
    h.provider.reportAuthenticationFailure(old.revision);
    expect(h.provider.getStatus().state).toBe("ready");
    h.provider.reportAuthenticationFailure(current.revision);
    expect(h.provider.getStatus().state).toBe("failed");
  });

  it("keeps lifecycle operations safe when observers or cleanup throw", () => {
    let change = () => {};
    const provider = createCredentialProvider({
      readGlobalApiKey: () => "key",
      readEnvironmentApiKey: () => undefined,
      onDidChangeConfiguration: (listener) => {
        change = listener;
        return {
          dispose: () => {
            throw new Error("cleanup failure");
          },
        };
      },
      invalidate: () => {
        throw new Error("invalidation failure");
      },
    });
    const revision = provider.acquire()!.revision;
    provider.onDidChange(() => {
      throw new Error("observer failure");
    });
    const other = vi.fn();
    provider.onDidChange(other);
    expect(() => change()).not.toThrow();
    expect(other).toHaveBeenCalledOnce();
    expect(provider.acquire()).toBeUndefined();
    expect(() => provider.dispose()).not.toThrow();
    expect(() => provider.dispose()).not.toThrow();
    change();
    provider.reportAuthenticationFailure(revision);
    expect(provider.getStatus().state).toBe("failed");
  });

  it("unsubscribes listeners and prevents acquisition after disposal", () => {
    const h = harness("key");
    const listener = vi.fn();
    const subscription = h.provider.onDidChange(listener);
    subscription.dispose();
    h.setSetting("another-key");
    expect(listener).not.toHaveBeenCalled();
    h.provider.dispose();
    expect(h.unsubscribe).toHaveBeenCalledOnce();
    expect(h.provider.acquire()).toBeUndefined();
    expect(h.provider.getStatus().state).toBe("failed");
  });
});

describe("VS Code credential adapter", () => {
  it("only reads the user or machine setting and ignores unrelated changes", () => {
    let listener: (event: {
      affectsConfiguration: (section: string) => boolean;
    }) => void = () => {};
    const inspect = vi.fn(() => ({
      globalValue: undefined,
      workspaceValue: "workspace-secret",
      workspaceFolderValue: "folder-secret",
    }));
    const host = {
      getConfiguration: vi.fn(() => ({ inspect })),
      onDidChangeConfiguration: (callback: typeof listener) => {
        listener = callback;
        return { dispose() {} };
      },
    };
    const invalidate = vi.fn();
    const provider = createVSCodeCredentialProvider(
      host,
      { OPENAI_API_KEY: "environment-key" },
      invalidate,
    );
    expect(provider.acquire()?.apiKey).toBe("environment-key");
    expect(host.getConfiguration).toHaveBeenCalledWith("openaiNextEdit");
    expect(inspect).toHaveBeenCalledWith("apiKey");
    listener({ affectsConfiguration: () => false });
    expect(invalidate).not.toHaveBeenCalled();
    listener({ affectsConfiguration: (section) => section === "openaiNextEdit.apiKey" });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(provider.acquire()).toEqual({ apiKey: "environment-key", revision: expect.any(String) });
    expect(JSON.stringify(provider.getStatus())).not.toMatch(
      /workspace-secret|folder-secret|environment-key/,
    );
  });

  it("registers the machine-scoped API key configuration in the extension manifest", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
      contributes: { configuration: { properties: Record<string, unknown> } };
    };
    const properties = manifest.contributes.configuration.properties;
    expect(properties["openaiNextEdit.apiKey"]).toEqual(
      apiKeyConfiguration.properties["openaiNextEdit.apiKey"],
    );
    expect(properties["openaiNextEdit.anticipation"]).toEqual(
      ANTICIPATION_CONFIGURATION["openaiNextEdit.anticipation"],
    );
    expect(properties["openaiNextEdit.apiKey"]).toMatchObject({
      type: "string",
      scope: "machine",
    });
  });

  it("declares a machine-scoped API key setting", () => {
    expect(apiKeyConfiguration.properties["openaiNextEdit.apiKey"]).toMatchObject({
      scope: "machine",
      type: "string",
    });
  });
});
