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
- A foreground request on the `continuation` route (fill-in-the-middle) can
  survive consecutive insertions and verified same-line Backspace edits
  at its cursor. A diagnostics update alone keeps the request running while
  its editor state and context remain valid.
  Once the response arrives, [verify the returned span](completion.md) against
  the original snapshot and compare the proposed document with the latest
  verified snapshot. Present the remaining insertion at the current cursor
  on a match, or clear the suggestion if typing consumed it. On divergence,
  request a fresh suggestion for the current document. Typing still cancels an
  in-flight `next-edit` request, even when it would have proposed an insertion.
- VS Code can report several document changes before the corresponding
  caret movements. For example, typing `co` can produce both changes before
  the caret reaches the end of `c`. While the caret catches up, keep the
  request pending at verified intermediate positions. Only show the
  remainder once the caret reaches the final position. Moving back after
  that point counts as navigation.
- Invalidate pending work on other edits, close or editor switch, unrelated
  selection or focus changes, and changes to eligibility, configuration, or
  credentials. Call `dispose()` on deactivation.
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
  value up to 2,147,483,647 overrides the delay. Invalid or oversized delays
  suppress retriggering. A later exit replaces the pending timer, and
  any explicit trigger or invalidation cancels it.

Consumers that compute or hold speculative work must use the same document
and revision identities and revalidate at their own async boundaries before
publishing through the foreground lifecycle.

## Publishing a precomputed edit

Use `publish(snapshot, edit)` for validated reuse or the next edit from an
acceptance queue. Pass the exact snapshot the edit was computed against.
Publication calls none of the context, history, intent, or request callbacks.

Publication is synchronous. It validates the snapshot, eligibility, and edit
range before superseding any pending foreground work. It revalidates freshness
after cancellation and presentation callbacks. It returns `true` only if the
edit remains staged as the current preview. A `false` result means the caller
must treat the edit as unpublished. Publication does not apply the edit.
Navigation and acceptance use the same guards as for a foreground result,
including the adapter's version check at the mutation boundary.

`ForegroundEdit.postApplyCursor` is an optional UTF-16 offset into the
document after replacement. It defaults to the end of the inserted text.
The coordinator rejects offsets outside the resulting text, unsafe integers,
and offsets that split a surrogate pair or CRLF. An explicit offset stays with
the preview through navigation and is passed to the apply callback. After
the version-bound edit succeeds, the adapter places the cursor at
`edit.postApplyCursor ?? (edit.start + edit.text.length)`.
