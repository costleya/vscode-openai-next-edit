# Credentials integration

The extension manifest registers the machine-scoped `openaiNextEdit.apiKey` setting, matching the exported `apiKeyConfiguration` object. Only its explicit user-level value is read; workspace and folder overrides are ignored. A blank user value falls back to `OPENAI_API_KEY` inherited by the extension host. No environment files are read.

Runtime integration remains for #57. During activation, call `createVSCodeCredentialProvider(vscode.workspace, process.env, invalidate)` and register the returned provider for disposal. The synchronous `invalidate` callback must cancel in-flight requests, clear cached results, and dispose authenticated connections before returning. If invalidation throws, the provider blocks further acquisitions until a later setting change successfully invalidates again. Disposal also calls it.

Call `acquire()` immediately before starting authenticated work and retain its revision alongside the request. Supply the key only to the transport. On an authentication rejection, call `reportAuthenticationFailure(revision)`; stale failures are ignored. Subscribe with `onDidChange` and inspect `getStatus()` on activation for a sanitized, actionable status. Deduplicate user-facing notifications by status state so repeated setting changes or failures do not create notification spam. Never include the acquired key in logs, diagnostics, events, or prompts.

The environment belongs to the extension host, including a remote host when the extension runs remotely. If an external environment variable changes, fully restart VS Code from a shell that inherits the new value; reloading a window may retain the parent process environment. This integration has not been verified in a real editor or remote host.

Foundation integration must replace any separate controls credential resolution with this single provider and forward its revision invalidation to controls, the request provider, and connection lifecycle.
