# OpenAI Next Edit setup

The current package establishes the extension foundation. Generated suggestions
and their complete editor interaction still require integration and installed
acceptance. This guide documents the current package prerequisites and the
credential contract for that integration.

## Install

For the first release, use desktop VS Code 1.105 or later on macOS. The extension identifier is
`costleya.openai-next-edit`. The package uses the proposed
`inlineCompletionsAdditions` API, so launch the supported editor build with the
proposal enabled.

Install the supplied VSIX and launch the editor:

```sh
code --install-extension ./openai-next-edit.vsix
code --enable-proposed-api costleya.openai-next-edit
```

Compatibility of the proposed API with each supported editor build is verified
as part of release acceptance. The release owner supplies the verified package
and its supported build information.

## Configure a credential

If the extension host already inherits `OPENAI_API_KEY`, credential setup uses
that value automatically. Otherwise, open VS Code **User Settings**, search for
`openaiNextEdit.apiKey`, and enter your key. This is a machine-scoped string
setting. Keep the key out of workspace settings, source control and shared
captures.

The credential contract gives a nonblank explicit user setting precedence over
the inherited environment. Clearing the setting falls back to the environment.
The extension does not load local environment files. These behaviors are checked
by the integration and installed acceptance work before release.

To change an inherited environment value, fully quit VS Code and relaunch it
from the updated environment. A window reload can retain the original parent
process environment. For a remote extension host, the relevant environment is
the host's environment.

## Verification ownership

The development and release workflow owns package verification and acceptance
evidence. Users install the supplied package and configure their credential;
they do not need to resolve package identifiers, inspect the manifest or execute
the acceptance matrix.

The existing automated commands cover repository checks, type checking,
packaging and package-content verification:

```sh
vp run check
vp lint
vp fmt --check
vp run typecheck
vp test run --coverage
vp run package:vsix
```

The existing `vp run test:editor openai-next-edit.vsix` command installs into an
isolated VS Code profile and exercises controlled extension-host behavior
without inference. It retains a receipt and the package hash. Visible previews,
physical shortcut behavior and live-model outcomes require the separate
installed-editor validation. Results belong in the
[acceptance record](installed-editor-acceptance.md).

Release validation also owns confirmation of implemented suggestion controls,
defaults, credential changes and recovery, and final user-facing instructions.
The current foundation package does not yet expose the complete suggestion
experience described by those acceptance scenarios.
