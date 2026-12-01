# Model provider

The provider sends a single foreground request to the OpenAI Responses API.
`createModelProvider` defaults to `gpt-6-luna`. The extension uses that model for
cursor completion and `gpt-6.1-terra` for next edits, including anticipated
requests. Both use Fast mode (`service_tier: "fast"`). A request can select a
model; a `model` passed when creating the provider overrides request selection.
Cursor completion requests use reasoning effort `low`. Next-edit requests use
`none`. Selected models must support the requested effort and Fast mode.
Response storage is disabled. Foreground next edits can consume incremental
output from the Responses WebSocket, so a complete validated edit can reach the
editor before the response finishes. The final provider outcome includes the
complete response. Both next-edit routes use Responses API Structured Outputs
with a strict schema in `text.format`. Cursor completion uses plain text.
Cursor completion and the HTTPS fallback consume completed responses.

The extension supplies a credential getter backed by its configured settings or
the inherited environment. The provider reads the credential when a request
starts, so queued and subsequent requests use the current credential. The
extension can abort obsolete work when settings change or it deactivates.

Each provider instance admits one active request and one queued request.
Requests beyond that limit return `busy`. The deadline defaults to 30 seconds
and includes time spent in the queue. Composition can set it through
`timeoutMs`. A caller can pass an `AbortSignal` to
cancel either active or queued work. Each request has its own response and
cancellation state. Node's fetch transport manages connection reuse. The next
request can proceed after a cancellation or connection failure.

Completed outcomes carry raw text for the completion or next-edit caller to
interpret. The caller owns prompt construction, output validation, and
recognizing a valid no-edit result. Provider outcomes expose token and cache
counts when available. Failure outcomes expose a typed category and, where
applicable, the HTTP status. Avoid logging the returned text, prompt, credential,
or upstream error body.

The optional fourth argument to `request(input, signal, observer, onTextDelta)`
receives fragments of the assistant's output text over the WebSocket. A fragment
can end inside a JSON string. Next-edit callers assemble and validate a whole
edit before offering it, then retire any outstanding previews if the stream
fails. The terminal response remains authoritative. Callers also handle a
completed response with no preceding deltas, including an HTTPS fallback.

Live project access and effective service tier require verification with an
authorized API credential.

- [GPT-6 Luna model](https://developers.openai.com/api/docs/models/gpt-6-luna)
- [Fast mode](https://developers.openai.com/api/docs/guides/fast-mode)

A caller may pass a request-scoped `ProviderObserver` as the third argument
to `request(input, signal, observer)`. It receives one settlement snapshot
with `status`, `dispatchAttempts`, optional `dispatchedAtMs`, and optional
numeric `usage`. A dispatch
attempt means the transport function was invoked, including a synchronous
transport failure. Requests rejected before dispatch report zero attempts.
Cancellation and timeout retain the count of attempts already made.

`dispatchedAtMs` is sampled immediately before transport invocation using
`performance.now()`. It is absent when no dispatch occurs. Compare it only
with timestamps from the same process and monotonic clock to measure time
from scheduling to dispatch.

Usage fields in the observation contain only nonnegative safe integer token
counts. The snapshot contains no prompt, response text, credentials, paths, or
upstream error payload. Observer failures are isolated from the request.
Callers should keep the observer brief because it runs synchronously at
settlement.
