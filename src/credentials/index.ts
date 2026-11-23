import { randomUUID } from "node:crypto";

export interface Disposable {
  dispose(): void;
}

export type CredentialState = "ready" | "missing" | "failed";
export interface CredentialStatus {
  state: CredentialState;
  message: string;
}
declare const credentialRevisionBrand: unique symbol;
export type CredentialRevision = string & { readonly [credentialRevisionBrand]: true };

const createCredentialRevision = (): CredentialRevision => randomUUID() as CredentialRevision;

export interface Credential {
  apiKey: string;
  revision: CredentialRevision;
}
export interface CredentialProviderOptions {
  readGlobalApiKey(): unknown;
  readEnvironmentApiKey(): unknown;
  onDidChangeConfiguration(listener: () => void): Disposable;
  invalidate(): void;
}
export interface CredentialProvider {
  acquire(): Credential | undefined;
  getStatus(): CredentialStatus;
  reportAuthenticationFailure(revision: CredentialRevision): void;
  onDidChange(listener: (status: CredentialStatus) => void): Disposable;
  dispose(): void;
}

const statuses = {
  ready: { state: "ready", message: "OpenAI API key is available." },
  missing: {
    state: "missing",
    message:
      "Set the OpenAI API key in user settings or set OPENAI_API_KEY in the extension host environment.",
  },
  invalid: {
    state: "failed",
    message:
      "Check the OpenAI API key in user settings or OPENAI_API_KEY; it must not contain whitespace or control characters.",
  },
  rejected: {
    state: "failed",
    message:
      "OpenAI rejected the API key. Update it in user settings or the extension host environment.",
  },
  unavailable: {
    state: "failed",
    message: "OpenAI credentials are unavailable. Reload the extension and check its settings.",
  },
  disposed: { state: "failed", message: "OpenAI credentials are no longer available." },
} satisfies Record<string, CredentialStatus>;

export function createCredentialProvider(options: CredentialProviderOptions): CredentialProvider {
  // An authentication result belongs to the credential used to start the request.
  let revision = createCredentialRevision();
  let currentStatus: CredentialStatus = statuses.missing;
  let apiKey: string | undefined;
  let disposed = false;
  let processingChange = false;
  let pendingChanges = 0;
  const listeners = new Set<(status: CredentialStatus) => void>();
  const status = (): CredentialStatus => ({ ...currentStatus });
  const notify = () => {
    for (const listener of listeners) {
      try {
        listener(status());
      } catch {
        // Observers cannot interfere with credential lifecycle changes.
      }
    }
  };
  const refresh = () => {
    const readingRevision = revision;
    try {
      const globalValue = options.readGlobalApiKey();
      const selected =
        globalValue == null || (typeof globalValue === "string" && !globalValue.trim())
          ? options.readEnvironmentApiKey()
          : globalValue;
      if (disposed || readingRevision !== revision) return;
      if (selected == null || (typeof selected === "string" && !selected.trim())) {
        currentStatus = statuses.missing;
        apiKey = undefined;
      } else if (
        typeof selected !== "string" ||
        /\s/u.test(selected.trim()) ||
        Array.from(selected).some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        })
      ) {
        currentStatus = statuses.invalid;
        apiKey = undefined;
      } else {
        currentStatus = statuses.ready;
        apiKey = selected.trim();
      }
    } catch {
      if (!disposed && readingRevision === revision) {
        currentStatus = statuses.unavailable;
        apiKey = undefined;
      }
    }
  };
  refresh();
  const handleConfigurationChange = () => {
    if (disposed) return;
    revision = createCredentialRevision();
    apiKey = undefined;
    currentStatus = statuses.unavailable;
    pendingChanges++;
    if (processingChange) return;
    processingChange = true;
    let failed = false;
    while (pendingChanges > 0 && !disposed) {
      pendingChanges--;
      try {
        options.invalidate();
      } catch {
        // Any failed invalidation blocks the entire reentrant batch.
        failed = true;
      }
      if (!disposed && pendingChanges === 0 && !failed) refresh();
    }
    processingChange = false;
    if (disposed) return;
    notify();
  };
  let subscription: Disposable;
  try {
    subscription = options.onDidChangeConfiguration(handleConfigurationChange);
  } catch {
    apiKey = undefined;
    currentStatus = statuses.unavailable;
    subscription = { dispose() {} };
  }
  return {
    acquire: () =>
      currentStatus.state === "ready" && apiKey !== undefined ? { apiKey, revision } : undefined,
    getStatus: status,
    reportAuthenticationFailure(failedRevision) {
      if (disposed || failedRevision !== revision || currentStatus.state !== "ready") return;
      apiKey = undefined;
      currentStatus = statuses.rejected;
      notify();
    },
    onDidChange(listener) {
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      revision = createCredentialRevision();
      apiKey = undefined;
      currentStatus = statuses.disposed;
      try {
        options.invalidate();
      } catch {
        /* Disposal remains final. */
      }
      try {
        subscription.dispose();
      } catch {
        /* Disposal remains final. */
      }
      notify();
      listeners.clear();
    },
  };
}

export interface ConfigurationHost {
  getConfiguration(section: string): {
    inspect(key: string): { globalValue?: unknown } | undefined;
  };
  onDidChangeConfiguration(
    listener: (event: { affectsConfiguration(section: string): boolean }) => void,
  ): Disposable;
}

export function createVSCodeCredentialProvider(
  host: ConfigurationHost,
  environment: Readonly<Record<string, string | undefined>>,
  invalidate: () => void,
): CredentialProvider {
  return createCredentialProvider({
    readGlobalApiKey: () => host.getConfiguration("openaiNextEdit").inspect("apiKey")?.globalValue,
    readEnvironmentApiKey: () => environment.OPENAI_API_KEY,
    onDidChangeConfiguration: (listener) =>
      host.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("openaiNextEdit.apiKey")) listener();
      }),
    invalidate,
  });
}

export const apiKeyConfiguration = {
  title: "OpenAI Next Edit",
  properties: {
    "openaiNextEdit.apiKey": {
      type: "string",
      default: "",
      scope: "machine",
      description:
        "OpenAI API key. When blank, uses OPENAI_API_KEY from the extension host environment.",
    },
  },
} as const;
