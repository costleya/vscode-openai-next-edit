# OpenAI Next Edit

Code continuation and related edit suggestions for desktop VS Code.

This build requires VS Code 1.144.0 or later and its proposed
`inlineCompletionsAdditions` API. Launch the supported editor with
`--enable-proposed-api costleya.openai-next-edit`. Reverify proposal compatibility
when upgrading the editor. The package identifier is `costleya.openai-next-edit`.

Configure `openaiNextEdit.apiKey` in User Settings, or inherit `OPENAI_API_KEY`
when starting VS Code. A nonblank User setting takes precedence. Workspace
settings cannot supply the credential.

Automatic and manual suggestion requests send OpenAI an excerpt of the active
file around the cursor and can include excerpts from up to five related files.
Next-edit requests can also include recent edits and diagnostic locations.
Set `openaiNextEdit.relatedContext` to `0` to omit related-file excerpts.
Git ignore rules and `openaiNextEdit.exclusions` apply to active and related
files. The sensitive-filename safeguard covers new files. To keep a committed
sensitive file out of requests, add a matching ignore rule or exclusion.
Suggestion generation uses a persistent OpenAI Responses API WebSocket, with HTTPS as a
fallback if the socket cannot open.

For a [fill-in-the-middle completion](docs/completion.md), the extension
captures the text on both sides of the cursor and asks the model to return
that span with the gap filled. It checks both ends exactly and offers only the
new text. If you keep typing while the request runs, the preview skips
characters you've already entered. This works the same way across languages.

IntelliSense-guided fill-in-the-middle (FIM) completions are enabled by
default. On eligible requests, the extension asks VS Code for completions
at the cursor and sends plain candidate text and nearby active-file code to
the OpenAI Decisions API over HTTPS. Decisions compares the eligible
candidates with a “none” option in one question. Only the selected candidate
guides FIM, and only when Decisions reports confidence of at least 0.40.
If you have typed `console.lo` and `log` qualifies, the insertion must start
with `g`, so accepting it can produce `console.log(message)`.
If no candidate qualifies or ranking is
unavailable, FIM can generate an unrestricted insertion. To disable the
additional Decisions request, set `openaiNextEdit.intelliSenseShortlist` to
`false` in User Settings.

Use **Request Suggestion** from the Command Palette or the status bar menu.
Use the contributed acceptance, target navigation, and dismissal commands for
edit suggestions. Native inline suggestions also support the editor's inline
acceptance controls. The status bar menu provides enable, pause, resume, setup,
and log actions.

A next-edit request can suggest up to three related edits. The first preview
can appear while the model is still generating later edits. Press **Tab** to
accept the visible edit. If another edit is ready, its preview appears against
the updated document. Press **Escape** to dismiss a preview and discard the
remaining suggestions. Typing a different change also discards the sequence.

After you accept an edit, OpenAI Next Edit can request a follow-up suggestion
for a nearby line while the editor is idle. This can send additional OpenAI API
requests and incur usage charges even if you never use the suggestion. Pause
or disable suggestions from the status bar menu to stop this work.

Use this build in ordinary writable editors outside active snippets. VS Code's
extension API does not expose active snippet or per-editor read-only state to
the automatic request path. The contributed commands and keyboard shortcuts
are disabled in those UI contexts, but automatic requests can still run there.

## Development

Use Node.js 26 and pnpm 12.8.1.

```sh
vp install --frozen-lockfile
vp run typecheck
vp test run --coverage
vp run check
vp lint --deny-warnings
vp fmt --check
vp run duplication
vp run package:vsix
vp run test:editor openai-next-edit.vsix
NEXT_EDIT_STREAM_EDITOR=1 vp run test:editor openai-next-edit.vsix
```

The editor fixture installs the VSIX into a temporary isolated profile and uses
controlled results to exercise actual editor APIs. It requires the supported
desktop editor and a graphical session. The streaming scenario holds a
controlled response open while the fixture accepts and dismisses next edits
using the editor's keyboard shortcuts. Packaging checks require `unzip`.
Production code under `src/` requires 100% line and branch coverage per file.

See [extension foundation](docs/extension-foundation.md) for host contracts and
[installed editor acceptance](docs/installed-editor-acceptance.md) for the full
product verification matrix. Licensed under MIT.
