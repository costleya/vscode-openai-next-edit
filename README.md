# OpenAI Next Edit

This package establishes the extension host foundation. It does not yet generate suggestions or make network requests.

VS Code 1.105 or later is the API baseline. Native edit previews use the `inlineCompletionsAdditions` proposal. Launch the supported desktop editor with `--enable-proposed-api costleya.openai-next-edit` when testing this adapter. Proposal compatibility must be checked for each supported build. The fixture boundary in `src/extension.ts` accepts a controlled result and observes document changes so editor integration can be exercised without inference.

Use Node 24 and pnpm 12.8.1. Run `vp install --frozen-lockfile`, `vp run typecheck`, `vp test`, `vp run build`, and `vp run package:vsix` to develop and package. `vp lint`, `vp fmt --check`, `vp run check`, and `vp test run --coverage` provide additional automated checks. The package command verifies the VSIX file list.

Licensed under the MIT License; see LICENSE.

The exported `createFoundation` fixture accepts an asynchronous request callback. Its snapshot cursor and result range use UTF-16 offsets, matching VS Code document offsets. Its change callback receives document identity, version, and the event's offset, length, and inserted text. The disposable returned by the fixture removes the provider and listener. Actual editor edit APIs should be exercised by the editor fixture; the extension does not apply fixture results itself.

After packaging, `vp run test:editor openai-next-edit.vsix [code-cli]` installs the VSIX in an isolated VS Code profile and runs the extension-host fixture. It exercises an injected inline request, document snapshots and change events, a workspace edit, and disposal without inference. It does not establish that a suggestion was visually displayed or accepted. The command retains its temporary evidence directory and records the VSIX hash in the receipt.
