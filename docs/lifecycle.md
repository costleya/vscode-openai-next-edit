# Foreground suggestion lifecycle

Create one foreground coordinator per extension session with
`createForegroundCoordinator(host)` from `src/lifecycle/index.ts`. Both automatic
editor triggers and the manual command call `trigger(kind)`. Pending requests
with the same snapshot share a promise, and a current preview satisfies a
repeated trigger. The first trigger's kind is passed to intent routing.

## Host integration

- Read the active editor synchronously for `snapshot()`. Supply the document
  URI, version, text, language, UTF-16 cursor and `selection: Readonly<TextRange>`, and an
  editor instance ID that distinguishes split editors and close/reopen cycles.
  Supply opaque `configurationRevision` and `credentialRevision` values. Advance them on
  changes, including credential removal. Resolve credentials from VS Code
  settings or the inherited process environment.
- Report eligibility on every read. Both trigger kinds require a focused,
  enabled, supported, writable editor. Exclusions, snooze, multiline
  selections, active snippets, large documents, and recent bulk edits block
  dispatch. The adapter owns classification and clears transient flags when
  the editor recovers.
- Adapt `collectContext` and `HistoryTracker.getRecords()` through the context
  and history callbacks. Apply the outbound exclusion policy to history as
  well as context. The intent callback selects completion or edit behavior.
  Pass the abort signal to the provider and return an edit only for a complete,
  validated result. An absent context, intent, or result ends the request.
- Call `invalidate()` on edits, close or editor switch, unrelated selection or
  focus changes, and changes to eligibility, configuration, or credentials.
  Call `dispose()` on deactivation. An edit always invalidates the prior
  result, including typing that matches the suggestion.
- Use `navigate()` for explicit navigation to the current suggestion. The
  reveal callback must synchronously place a collapsed selection at the
  requested offset. The adapter should distinguish that selection event from
  unrelated navigation so the coordinator can validate the destination and
  present the preview there.
- Await `accept()` to learn whether the edit was applied. The apply callback
  must enforce the
  expected editor and document version at the mutation boundary. If the
  editor API queues a versioned operation, enqueue it synchronously and
  carry the version check with that operation. Preview rendering must also honor the bound snapshot.
- When the adapter detects a context exit, invalidate obsolete work first,
  then call `contextExited()`. Retriggering is off by default. Setting
  `contextExitDelay` to `true` uses 1,500 ms, and a nonnegative millisecond
  value overrides the delay. A later exit replaces the pending timer, and
  any explicit trigger or invalidation cancels it.

Consumers that compute or hold speculative work must use the same document
and revision identities and revalidate at their own async boundaries before
publishing through the foreground lifecycle.
