# Installed matrix fixture

This MIT extension creates a session from the installed product. Editor mode substitutes controlled editor-session results and bypasses the provider. Transport mode uses the installed provider with a controlled, deny-by-default fetch wrapper; it does not contact a real service. Each mode proves only the behavior it exercises; visual, physical-key and platform behavior require separate observation. The active product session is deactivated and replaced until reload; use only a disposable profile and synthetic workspace. No credential or network call is used; an in-process dummy key is restored on disposal.

Run the finite checks from the repository root before packaging. The command
builds the fixture and copies the repository's MIT license into the package
directory:

```sh
vp run test:acceptance-fixtures
```

Edit `editor-scenarios.json` for synthetic documents and canned editor edits,
and `transport-fixtures.json` for controlled provider payloads. The parser
checks read their expected results separately from `parser-cases.json`.
Vite+ bundles the runtime JSON into the fixture VSIX.

Each scenario's `defaultEditorResult` names an option in the Result picker and
`defaultTransportResult` names an option in the transport picker. Queue cases
use the Queue command to publish their edits. Their defaults produce no edit.
If the real request route differs from the scenario's default payload, the
transport abstains and records `transportDefaultRouteMismatch`. Use a picker
override when deliberately testing a different payload.

```sh
cd acceptance/experiments/installed-matrix
../../../node_modules/.bin/vsce package --no-dependencies --out /tmp/next-edit-installed-matrix.vsix
```

Install alongside the product and launch with `--enable-proposed-api costleya.openai-next-edit --enable-proposed-api costleya.next-edit-installed-matrix-fixture`. The workspace must be a single local folder containing `.next-edit-fixture` with exact bytes `controlled-editor-fixture-v1`. Set `nextEditInstalledMatrix.disposableProfile` to `true` in user settings and `openaiNextEdit.anticipation` to `false`. Every command checks these prerequisites before writes. Reload disposes the fixture session; reprepare after reload.

Commands are in the command palette under **Matrix:**. Prepare creates a fresh synthetic file in a `matrix-run-*` directory and selects the scenario's default editor and transport responses from `editor-scenarios.json`. Use Result to override the editor response after preparing. The next Prepare resets overrides. Stage invokes the manual session trigger asynchronously; inspect a checkpoint for `response`/`triggerCompleted`, then invoke Inline Trigger and observe the editor. A returned or published candidate does not establish visible ghost text. Hold Next arms the next callback, and Release resolves the oldest held response even if aborted. Queue publishes a pair against a predicted post-acceptance snapshot; inspect `queuePublished` for both return values. Checkpoint writes a unique archived receipt containing synthetic buffer text, saved file bytes, UTF-16 offsets, version, callback count, and ordered timestamped events. It includes last observed buffers and saved bytes for every prepared document, including closed documents; open documents are read directly. Save explicitly through VS Code before a second checkpoint to capture accepted bytes on disk. The receipt contains only synthetic files and controlled event metadata. Dispose stops the fixture session; reload to restore the product session.

Suggested experiments (perform actual typing, native actions, navigation, keys and UI observations in the editor):

- E01: Prepare expression, then type `, 1` before `);`, observe automatic trigger and repeat with Stage. Checkpoint before and after acceptance.
- E02: Prepare multilineTS or multilinePython; type `const ` or remove `pass` as applicable, stage and inspect the full preview; repeat after undo/deletion. Python fixture starts with an empty body.
- E03: Prepare distant, rename the declaration manually, stage, navigate and accept; repeat with unrelated navigation.
- E04: Prepare widget and use native IntelliSense and acceptance keys. The default appends `x(0, 1)` at the caret after `Math.ma`. Visual reconciliation requires direct observation.
- E05: stage a preview, use extension dismissal and separately native hide/toolbar paths, retrigger and try acceptance. Trace native command dispatch independently. Repeat multiline acceptance, undo and redo.
- E06: Prepare anticipationFollow, accept the call, observe the interval and request counts, then make an unrelated edit.
- E07/E10: Prepare reuseSuffix; type a matching prefix, then divergence and cursor movement in separate runs. Override with reuseExplicit for a non-default post-apply cursor.
- E08: Prepare unicodeCRLF for a replacement with cursor zero. Override with unicodeDefault, invalidSurrogate and invalidCRLF to cover omitted and invalid offsets.
- E09: queued, Queue, navigate/accept twice; repeat with native commit and with an intervening unrelated edit. Inspect checkpoint events and counts; queue candidate publication is not proof of presentation.
- R01: Hold Next, Stage, edit and Stage B, then Release A; repeat across editor lifecycle and controls. Checkpoint request/abort/release order and saved text. Reload destroys the fixture host, so a held callback cannot be released across reload.
- R02: use the editor to create a selection, snippet, unsupported context, oversized file, or bulk edit, then request and recover. Read-only and snippet limitations are described in the foundation documentation.
- C01/A02: exercise product controls and settings through the real UI, with checkpoints around pending and automatic/manual requests. Real snooze expiry requires its real duration; no clock is accelerated.

Counts represent controlled session callbacks, not network dispatch or foreground/speculative attribution. Automatic callbacks may occur between commands. Event timestamps use the extension host wall clock. Acceptance requires separate evidence of actual preview and physical key dispatch; record gaps or unsupported cases rather than inferring success.

## Snippets and read-only editors

Use editor mode and keep anticipation disabled throughout these scenarios.
**Matrix: Stage** requests the controlled
suggestion directly from the product session, so it also lets you exercise
the session guard when VS Code disables the product's Request command.

- **Prepare → baseline** opens a writable plaintext document. Use Stage and
  Checkpoint to establish the writable control. **Matrix: Insert Snippet**
  inserts two real placeholders. Use physical Tab and Shift+Tab between
  placeholders, checkpoint before and after typing, and avoid Escape before
  a snippet checkpoint because it exits snippet mode.
- For the existing-suggestion case, prepare a fresh baseline and run
  **Matrix: Visible Then Snippet**. Observe the suggestion, then run
  **Insert Snippet**, use physical Tab, and checkpoint. A request or inline
  trigger can complete before the editor displays anything.
- **Prepare → readonlyFile** opens a file with mode `0444`. Enable
  `files.readonlyFromPermissions` before opening it to test that platform
  behavior. To exercise VS Code's editor-specific read-only toggle, prepare a
  fresh baseline and toggle the active editor instead.
- **Prepare → readonlyVirtual** opens a document from a read-only file-system
  provider. Both its scheme and writability differ from an ordinary file, so
  a suppressed request alone cannot identify which guard applied.
- **Prepare → diffOriginal** opens a file-to-file diff whose original may be
  editable. **Prepare → readonlyDiff** opens the same comparison against a
  read-only virtual original. Focus the original side before requesting or
  checkpointing. Opening a diff can focus the modified side.

The Matrix checkpoint captures the cursor, selections, controlled request
count, and effective read-only and diff settings. The product snapshot reports
file-system scheme writability. Check the editor's displayed read-only state
separately for chmod and editor-specific cases, and use placeholder selection
and key behavior to verify snippet mode. Virtual documents have buffer text
and a null saved-file field. Each Prepare makes a fresh run directory, so a
permission-read-only case can be repeated after Dispose or reload.

Automation can pass a known scenario name to `nextEditMatrix.prepare`. Running
Prepare from the command palette opens the scenario picker.

## Controlled transport mode

Start with **Matrix: Start Transport Mode** in a fresh fixture session, then Prepare and use the normal editor actions. To change the response, run **Matrix: Transport Mode and Result** after Prepare. Dispose before switching modes. This mode creates a product session without the request override and replaces the extension host global `fetch` with a deny-by-default wrapper: only the Responses endpoint and fixture dummy credential are accepted, with a 40-request cap. It never forwards to the original fetch. Dispose restores the original fetch after stopping the session. Keep the user-level API-key setting absent or blank so the dummy inherited key is selected. This seam is runtime-unverified until a transport receipt shows an actual dispatch.

The transport result picker supplies continuation, next edit, no edit, refusal, empty, formatting-only, malformed JSON, out-of-range anchor, HTTP 401, timeout and disconnect outcomes. The expressionEdit, multilineTSEdit, widgetEdit, nextEdit and noEdit responses are for next-edit routing; continuation, cachedContinuation, multilineTS, multilineTSFull, multilinePython, widget and formatting are for continuation routing. Choose according to the observed routeContract; a next-edit route for an expression is not by itself a failure. cachedContinuation reports four synthetic cached tokens to exercise client handling, not a real cache hit. Select continuation after disconnect to test recovery. Hold preserves the pending response through abort until Matrix: Release; timeout instead honors cancellation. Timeout waits for the real provider timeout or cancellation. Receipt events record safe shape booleans, synthetic sentinel checks, status and synthetic usage classification, never request bodies, headers or response text. `containsSynthetic` is a coarse marker, not proof of complete allowed context. Set anticipation false before starting either mode; it may then be enabled deliberately for A01 while the fixture is active. Dispose remains available if settings change.

Before using a diagnostic summary, explicitly run OpenAI Next Edit: Show Diagnostics to refresh the document, then return to the synthetic file and checkpoint. Opening or focusing another document can invalidate a preview, so capture previews separately. The document is not refreshed automatically; its summary has unknown freshness and can contain events from an earlier session. A checkpoint summarizes an open `next-edit-diagnostics` document using a fixed whitelist of stage and reason categories and numeric counters. It records only whether selected synthetic source and dummy-key markers are absent; the diagnostic document text is never archived. Transport events classify the known instruction contract and record whether the two named synthetic exclusion sentinels are present in the request input. Prepare excluded to create a synthetic file with both sentinels; establish a positive control before interpreting an absent marker as exclusion. Neither marker tests nor synthetic cache usage establish broader privacy or a real cache hit.

The finite checks drive the actual provider envelope parser and next-edit validator through the fixture transport with synthetic input. They do not establish installed UI behavior.

Version 0.0.5 records sanitized session observer events with scope kinds and performance-clock timestamps. These clocks are separate from wall-clock fixture events and do not indicate screen paint. Prepare oversized creates exactly 1,000,001 UTF-16 code units. Checkpoints summarize buffers over 100,000 code units with UTF-16 length and SHA-256 of UTF-8 bytes instead of copying them; saved and buffer content are separately represented. Matrix: Bulk Edit and Request inserts 1,001 characters in one edit and immediately starts a manual request; inspect callback/endpoint events and observer records, then wait past the actual cooldown before a separate recovery Stage. `responsesEndpointAttempt` records exact endpoint attempts before the synthetic-file gate and reads no headers or body; unrelated endpoints are rejected separately. The observer collects only allowlisted fields in memory and does not perform I/O from its callback.

For TypeScript E02, multilineTSFull supplies the complete body at a blank body; multilineTSEdit replaces the `   const` line after typing that prefix and uses the next-edit route. Verify the observed routeContract before interpreting a result.

For E06, callThenRewrite returns `calculate()` on the continuation contract and a valid next-edit candidate changing it to `calculateAgain()` on the next-edit contract. Observe the actual request and whether the candidate is displayed or applied; an extra request alone does not prove a rewrite.

For Python E02, multilinePython is the blank-body continuation; multilinePythonEdit is the next-edit response for the same body after `pass` deletion. Use the observed routeContract.

Matrix: Native Action offers a fixed list of product request, navigate, accept and dismiss commands and native inline hide, commit and IntelliSense commands. It requires an active prepared synthetic editor and records only the action category and success or fixed failure category. It calls the registered command directly, bypassing command-palette enablement; command handler results do not establish that the product command is available in the palette.

Matrix: Run Controlled Calibration stops this fixture session and runs the fixed `benchmarks/editor-calibration.cjs` entry in controlled mode. Set the user-level `nextEditInstalledMatrix.benchmarkCheckout` to the absolute root of a compatible checkout containing the #58 runner; also opt in via user-level `nextEditEditorFixture.disposableProfile`, enable the product, keep anticipation off and leave the user API key blank. The benchmark applies its own zero-fetch gate and trial isolation. The command writes a sanitized `calibration-receipt.json` in the guarded workspace and leaves the product session inactive until reload. A controlled completed report is not a live benchmark or acceptance result.

The performance smoke command requires a compatible checkout containing the #59 entry `acceptance/performance/smoke-editor.cjs` and the verified window and recorder settings for that run.

Fixture events include extension-host performance-clock timestamps and sanitized diagnostic, focus, active-editor and visible-range changes for correlation with observer records. These do not establish native inline item lifetime or screen paint.

Prepare queuedInsertion before Queue to stage a first zero-width `new` insertion followed by a snapshot-bound `old` to `new` replacement. This supports a native inline commit experiment; publication alone does not establish preview visibility or acceptance.

For the bounded follow-up procedure see `docs/installed-matrix-followup-20.md` in the #20 acceptance evidence checkout. `anticipationFollow` and `callThenFollowup` provide a blank-body `calculate()` continuation and a distinct `old` → `new` next edit outside the accepted span. The post-acceptance cursor is 48 and the predicted next-line cursor is 49; use one Right movement and verify the snapshot.

For the pending anticipation race use `callThenFollowupHold`: its continuation is immediate and its next-edit `old` → `new` response waits for Matrix: Release, retaining that payload through cancellation. Establish the same-payload positive control with `callThenFollowup` first.

For C02, run **Matrix: Exclusions** (`nextEditMatrix.exclusions`) and select **Inspect**, **Exclude prepared file**, or **Restore**. Use the effective default-profile host, return to the prepared file before setting, and require the verified notification/event. Restoration is retained across reload in fixture workspace state until explicit Restore succeeds. Follow the exact sequence and recovery constraints in the bounded follow-up procedure. The finite checks verify command registration and behavior before packaging.

## Deletion and multiline replacement inputs (#30 correction)

These two cases require fixture 0.0.16 or later. They supply the missing
controlled inputs required by #22. Their installed preview and acceptance
results remain pending #20.

In editor mode use **Matrix: Prepare**, choose the exact case name below,
then use **Matrix: Stage**. Restore
editor focus and verify the selected case, current snapshot and visible preview
before acceptance. Initial selections are collapsed at the start of each
target, UTF-16 offset 34 (zero-based line 1, character 0).
No document bytes should change before acceptance.

For provider parsing use **Matrix: Start Transport Mode**, then Prepare the
same case in the transport session. Require an
observed next-edit routing contract and successful validation. These responses
are next-edit JSON and cannot serve as continuation positive controls. If the
route differs, record that limitation and use the controlled editor-mode path
for preview inspection. Follow the existing focus and scenario-isolation gates.
Do not infer readability from callback completion.

### deletion

Initial document (LF, including a final newline):

```text
function example(value: number) {
    console.log(value);
    console.debug(value);
    return value;
}
```

The candidate removes exactly the two indented logging lines, including both
line breaks. Expected accepted document:

```text
function example(value: number) {
    return value;
}
```

The following return line and closing brace remain byte-for-byte unchanged.
With no explicit post-apply cursor, acceptance leaves a collapsed selection at
UTF-16 offset 34 (line 1, character 0), the deletion start.
Capture deletion styling and exact saved bytes; undo must restore both lines.

### multilineReplacement

Initial document:

```text
function example(value: number) {
    return value;
}
```

The candidate replaces the complete indented return line and its newline with
several indented lines, including a blank line and a 187-character comment line.
Expected accepted document:

```text
function example(value: number) {
    const doubled = value * 2;

    // synthetic-preview-synthetic-preview-synthetic-preview-synthetic-preview-synthetic-preview-synthetic-preview-synthetic-preview-synthetic-preview-synthetic-preview-synthetic-preview-
    return doubled;
}
```

Acceptance leaves a collapsed selection at UTF-16 offset 274
(line 5, character 0), immediately before the preserved closing brace. Capture
the full preview at a narrow editor width and verify indentation, blank line
and long-line readability. Undo must restore the single original return line.

The finite parser check in this README validates the actual provider envelope
and next-edit parser for both payloads and checks the resulting document and
default cursor. It does not establish native editor rendering or undo behavior.

## Scrollable multiline insertion input (#30 correction)

Fixture 0.0.17 adds exactly one case, `scrollableMultiline`. In editor mode
choose it in **Matrix: Prepare**, then use **Matrix: Stage**.
Prepare centers the collapsed caret in the viewport. For provider parsing,
use **Matrix: Start Transport Mode**, then Prepare the same case.
The transport payload is a plain continuation; require
that routing contract before interpreting validation.

The exact initial buffer uses LF and a final newline. It consists of 120
numbered comment lines `// before 001\n` through `// before 120\n`, then
the following body, then 120 comment lines `// after 001\n` through
`// after 120\n`. The numbered ranges are inclusive, three digits, with
one space after `//` and between the word and number.

```text
function double(value: number) {

}
```

The blank body line contains exactly four spaces. Its exact body string is
`function double(value: number) {\n    \n}\n`. Initial buffer length is
3280 UTF-16 code units. The collapsed request caret is offset 1717, line 121,
character 4 (line/character indexes are zero-based). The candidate inserts
exactly `const doubled = value * 2;\n    return doubled;` there. Expected
accepted body is below, with the numbered comments unchanged:

```text
function double(value: number) {
    const doubled = value * 2;
    return doubled;
}
```

Expected final length is 3326 UTF-16 code units. Default post-apply cursor is
offset 1763, line 122, character 19, immediately after the inserted semicolon.
The finite parser check validates the entire final document and unchanged
padding, insertion range and calculated cursor.

For #21 scroll execution, first capture the visible complete multiline preview,
document version and caret. Perform a small native viewport scroll without
typing, clicking a different caret position or changing focus. Require an
actual `visibleRangesChange` and before/after visible ranges proving movement.
The padding allows movement above or below the insertion. Observe whether the
current preview follows its line and remains usable, per the existing #21
criteria. If no viewport movement occurs, the attempt is unverified. Keep
context-exit invalidation observations distinct from preservation of a current
preview. All actual scroll/rendering/acceptance evidence remains #20's work.

## Compatible multiline widget input (#30 correction)

Fixture 0.0.18 adds `widgetMultiline`. It uses the existing product
`createExtensionSession(api, context, dependencies)` seam. A fixture API facade
delegates provider registration to native VS Code and captures the actual
native callback's `selectedCompletionInfo` and the product's returned inline
edit. It forwards the original callback context, result objects, item identities
and lifecycle callbacks. Product source and diagnostic logging are unchanged.

Capture requires all of the existing user-level disposable-profile opt-in,
the current `widgetMultiline` scenario, a prepared allowed URI and the
`// MATRIX_WIDGET_CONTROLLED_V1\n` document prefix. Only this synthetic
scenario records selected text/ranges and returned edit text/ranges. Other
documents/providers continue normally without receipt capture. The existing
checkpoint stores `widgetInlineReceipt` events, including document version,
request cursor, `selectedCompletion` (or null with the widget closed),
`returnedInlineEdits`, and `sameVersion`. These are provider receipts, not
paint or acceptance receipts. Require a current version before interpreting
the result.

Choose **Matrix: Prepare → widgetMultiline**, then use **Matrix: Stage** in
editor mode. For the real parser path use **Matrix: Start Transport Mode**
before Prepare, and require continuation routing. The exact initial LF buffer,
including its final newline, is:

```text
// MATRIX_WIDGET_CONTROLLED_V1
function example() {
    fet
}
```

Initial length is 62 UTF-16 code units, request caret 59 (line 2, character 7),
and the typed word spans [56, 59). The controlled insertion is exactly
`ch("/api");\n    return true;`. The exact expected final document is:

```text
// MATRIX_WIDGET_CONTROLLED_V1
function example() {
    fetch("/api");
    return true;
}
```

Expected final length is 90 UTF-16 code units and the default collapsed
post-apply cursor is 87 (line 3, character 16), before the preserved newline.
The existing native TypeScript providers remain registered. The fixture adds
two explicitly labeled compatible choices, **MATRIX fetch** and **MATRIX fetch
call**, whose inserted text is respectively `fetch` and `fetch("/api")`.
Verify the actual selection in the provider receipt; a picker label or
screenshot alone is insufficient.

| Variant                                                                      | Required actual native selected completion          | Exact product-returned inline edit           | Expected accepted document            |
| ---------------------------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------- | ------------------------------------- |
| Widget closed                                                                | null                                                | [59, 59), `ch("/api");\n    return true;`    | Exact final document above            |
| Widget open, MATRIX fetch                                                    | [56, 59), `fetch`                                   | [56, 59), `fetch("/api");\n    return true;` | Exact final document above            |
| Change selection to MATRIX fetch call                                        | [56, 59), `fetch("/api")`                           | [56, 59), `fetch("/api");\n    return true;` | Exact final document above            |
| Type matching `ch` through the completed insertion, then select MATRIX fetch | [56, 61), `fetch` against updated document/caret 61 | [56, 61), `fetch("/api");\n    return true;` | Exact final document above, cursor 87 |

Use fresh prepared runs for acceptance comparisons. For selection change,
observe a new native callback receipt at the same document version after
choosing the second item; do not substitute a manual Stage for selection
reconciliation. For typing reuse, capture before/after request counts and the
updated version, then require the exact remainder and final bytes. Matching
typing should not cause a replacement inference solely for the remainder.
Return editor focus after palette/checkpoint actions before testing a key.
Capture the full multiline preview with the widget open and closed, then
physical acceptance and saved bytes independently. A returned item may be
suppressed by the editor; absence of a receipt cannot establish reconciliation.

Run the finite checks above, including the parser check and focused
native-registration simulation.

The simulation drives the actual product presentation/reconciliation code with
controlled native callback inputs and checks exact ranges, text and final
documents. Actual selected completion delivery, visibility, selection changes,
physical shortcuts and saved document outcomes remain installed checks for #20.
