# OpenAI Next Edit

Code continuation and related edit suggestions for desktop VS Code.

This build requires VS Code 1.144.0 or later and its proposed
`inlineCompletionsAdditions` API. Launch the supported editor with
`--enable-proposed-api costleya.openai-next-edit`. Reverify proposal compatibility
when upgrading the editor. The package identifier is `costleya.openai-next-edit`.

Configure `openaiNextEdit.apiKey` in User Settings, or inherit `OPENAI_API_KEY`
when starting VS Code. A nonblank User setting takes precedence. Workspace
settings cannot supply the credential.

The extension sends suggestions through a persistent OpenAI Responses API
WebSocket. If it cannot open the socket, it can use HTTPS for the request.

Use **Request Suggestion** from the Command Palette or the status bar menu.
Use the contributed acceptance, target navigation, and dismissal commands for
edit suggestions. Native inline suggestions also support the editor's inline
acceptance controls. The status bar menu provides enable, pause, resume, setup,
and log actions. Configure file exclusions with `openaiNextEdit.exclusions`.

Use this build in ordinary writable editors outside active snippets. VS Code's
extension API does not expose active snippet or per-editor read-only state to
the automatic request path. The contributed commands and keyboard shortcuts
are disabled in those UI contexts, but automatic requests can still run there.

## Development

Use Node.js 24 and pnpm 12.8.1.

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
```

The editor fixture installs the VSIX into a temporary isolated profile and uses
controlled results to exercise actual editor APIs. It requires the supported
desktop editor and a graphical session. Packaging checks require `unzip`.
Production code under `src/` requires 100% line and branch coverage per file.

See [extension foundation](docs/extension-foundation.md) for host contracts and
[installed editor acceptance](docs/installed-editor-acceptance.md) for the full
product verification matrix. Licensed under MIT.
