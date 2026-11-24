# Suggestion diagnostics

Diagnostics are local. Expose `render()` through a read-only VS Code virtual document registered with `DIAGNOSTIC_DOCUMENT_SCHEME` (`next-edit-diagnostics`). Render the current snapshot when the user opens or explicitly refreshes the document. Each line is a JSON object. `snapshot()` returns the most recent events in recording order.

Call `begin()` once per suggestion attempt, including attempts that fail eligibility before any network request. Pass the resulting scope through routing, transport, validation, and presentation. Keep it with a suggestion until its final editor callback so acceptance and display can be correlated with the attempt that produced it. Identifiers are generated locally and are scoped to the sink instance.

| Stage                                   | When to record                                                            |
| --------------------------------------- | ------------------------------------------------------------------------- |
| `eligibility`, `routing`                | When the editor or router decides whether and how to request a suggestion |
| `request-start`, `first-token`          | At the transport start and the first token, when the provider exposes it  |
| `response-usable`                       | When a complete response is usable                                        |
| `validation`                            | When the validator reaches a decision                                     |
| `invalidation`, `reuse`, `anticipation` | When lifecycle, reuse, or anticipation logic makes a decision             |
| `provider-handoff`                      | When a suggestion is handed to the editor                                 |
| `displayed`, `accepted`                 | When the editor reports display or acceptance, respectively               |

`elapsedMs` measures elapsed time from `begin()` using a monotonic clock. Subtract the request-start value from a later milestone to measure time from transport start. Provider handoff and observed display are separate milestones. Emit display only when an editor signal is available.

The sink retains only schema version, generated request ID, stage, timing, an optional allowlisted reason, and optional nonnegative integer counters. Use `requestCount` for the number of network requests made in the attempt so far and report token counters only when supplied by the provider. Map errors to reason codes at the call site. In particular, use `no-edit` and `unchanged` for normal abstention, `invalid-response` for malformed output, `refusal` for a model refusal, and `timeout`, `cancelled`, `transport-error`, `authentication-error`, or `rate-limit` for operational outcomes. The sink has no fields for source, paths, prompts, responses, or credentials, and sends no telemetry.

Check `isDiagnosticDocument(document.uri.scheme)` at editor eligibility and context intake, before reading text or opening a request scope. Skip the diagnostics virtual document and VS Code Output documents for suggestion triggers, history capture, and context selection. This prevents viewing or refreshing diagnostics from triggering more diagnostics.

The in-memory snapshot holds the last 256 events by default, with a configurable maximum of 1,024. The rendered document uses the same bounded snapshot. A long-running attempt can therefore outlive the retention window for its earliest events.

## Example output

```jsonl
{"version":1,"requestId":1,"stage":"eligibility","elapsedMs":0,"reason":"eligible"}
{"version":1,"requestId":1,"stage":"routing","elapsedMs":1}
{"version":1,"requestId":1,"stage":"request-start","elapsedMs":2,"requestCount":1}
{"version":1,"requestId":1,"stage":"first-token","elapsedMs":38}
{"version":1,"requestId":1,"stage":"response-usable","elapsedMs":50,"inputTokens":125,"outputTokens":8,"cachedInputTokens":64}
{"version":1,"requestId":1,"stage":"validation","elapsedMs":51,"reason":"success"}
{"version":1,"requestId":1,"stage":"provider-handoff","elapsedMs":53}
{"version":1,"requestId":1,"stage":"displayed","elapsedMs":60}
{"version":1,"requestId":1,"stage":"accepted","elapsedMs":190}
{"version":1,"requestId":2,"stage":"validation","elapsedMs":48,"reason":"no-edit"}
{"version":1,"requestId":3,"stage":"validation","elapsedMs":55,"reason":"invalid-response"}
{"version":1,"requestId":4,"stage":"request-start","elapsedMs":0,"requestCount":1}
{"version":1,"requestId":4,"stage":"invalidation","elapsedMs":120,"reason":"timeout"}
```

For a capacity of two, recording the last three events above leaves the two events for request 4 in `snapshot()`. The rendered view shows those same two events.

## Extension composition handoff

The foundation owner should register a text document content provider for `DIAGNOSTIC_DOCUMENT_SCHEME` and an `openaiNextEdit.showDiagnostics` command under the extension identifier `costleya.openai-next-edit`. The command can open `next-edit-diagnostics:/suggestions.jsonl` with `workspace.openTextDocument` and `window.showTextDocument`. The provider returns `diagnostics.render()`. Register the provider and command disposables in the extension context. Refresh an already-open document only on an explicit user command through the provider's `onDidChange` event.

Create one sink per extension activation. The public entry point is `src/diagnostics/index.ts`, which exports `createDiagnostics`, `isDiagnosticDocument`, `DIAGNOSTIC_DOCUMENT_SCHEME`, and the event, scope, options, stage, reason, and details types. Consumers can type an injected sink as `ReturnType<typeof createDiagnostics>` and pass `DiagnosticScope` through request and editor state. A scope does not retain source or model text.

The integration owners need these call sites.

- Eligibility, context, and history intake must check `isDiagnosticDocument(uri.scheme)` before reading text, recording history, or beginning an attempt.
- The request coordinator calls `begin()` once per attempt and records eligibility, routing, and lifecycle invalidation decisions.
- The provider records transport start, optional first token, usable completion, operational outcome reasons, and provider-supplied usage counters.
- Response validation records normal abstention, refusal, invalid output, or success.
- Reuse and anticipation logic retain the relevant scope and record their own decisions.
- Presentation records provider handoff. Editor callbacks record observed display and acceptance using that same scope.

The virtual document registration, command contribution, and producer call sites belong to their respective integration modules. This module supplies the bounded sink, its rendering, and document eligibility predicate.
