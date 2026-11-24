# Suggestion controls

Suggestions start enabled. The status item opens a menu for requesting a suggestion, enabling or disabling suggestions, pausing for 15 minutes, 30 minutes, one hour, or four hours, and resuming. The enabled preference and file exclusions use user settings. Snooze stores an absolute deadline in workspace state so reopening the workspace preserves the remaining pause. Resume clears that deadline. The menu also opens setup, settings, and logs.

The manual command and automatic triggers both require suggestions to be enabled, the snooze to have expired, an eligible editor outside the configured exclusions, and available credentials. The manual command sends eligible requests through the shared request lifecycle. The lifecycle must revalidate current editor and credential state before showing or applying results.

## Extension integration

Foundation issue #3 owns manifest contributions and activation. Use `CONTROL_CONTRIBUTIONS` for the command, menu, and settings definitions. The definitions and adapter use the `openaiNextEdit` namespace. Activation owns the controls disposable and supplies the VS Code adapter with current editor eligibility, exclusion matching, and credential availability. Credential availability comes from VS Code settings or the inherited environment. Validate numeric settings at the point of use, including the 2,147,483,647 ms timer ceiling.

Lifecycle issue #12 owns request cancellation and preview cleanup. Route the controls invalidation callback to that cleanup when settings, pause state, or the active editor change. Gate automatic triggers with the same predicate the manual command uses. Call `requestStarted()` at dispatch and pass its token to `requestFinished(token, failed)` on every settlement, including cancellation and failure. Late callbacks for superseded requests leave the current status alone. Keep error status generic and send actionable details through the existing redacted logging path.
