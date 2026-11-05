# Vite+ toolchain

Use the Node.js and pnpm versions documented in [Install dependencies](dependency-installation.md).
Run these commands from the repository root:

```sh
vp install --frozen-lockfile
vp lint --deny-warnings
vp fmt --check
```

Install the Vite+ CLI before using these commands. Vite+ delegates dependency
operations to pnpm using the version declared in `package.json`. The manifest
also pins the local Vite+ toolchain to 1.3.0. Use `vp add`, `vp remove`, and
`vp update` for dependency changes and commit the resulting `pnpm-lock.yaml`
with any manifest changes. Use `vp fmt` to apply formatting.

The pack configuration builds the extension entry as CommonJS and leaves the
VS Code API external for the extension host. Run `vp run build` to create the
extension bundle.

## Tests

Run `vp test` for a finite test run and `vp test watch` for interactive watch
mode. Tests run in Node.js by default; mock the `vscode` module when testing
code that imports the VS Code API outside an extension host.

For agent work, use the s-obvious-dev-plugins shared watch workflow from the
repository root. The coordinating agent starts one named daemon per worktree,
shares its name with the other agents, and stops it after the final snapshot.

```sh
vitest-daemon start extension
vitest-daemon snapshot extension
vitest-daemon stop extension
```

Edits trigger reruns. Participating agents use `vitest-daemon snapshot extension`
to check results and `vitest-daemon output extension` to inspect logs.

## Coverage and commit hooks

Run `vp install --frozen-lockfile` in a clean checkout to install dependencies
and Husky's Git hooks. If lifecycle scripts were skipped, run `vp run prepare`.
Confirm `git config --get core.hooksPath` prints `.husky/_`.

The pre-commit hook runs `vp test run --coverage`, requiring 100% line and
branch coverage for each production JavaScript or TypeScript file under `src/`,
including files not imported by tests. Declaration and test files are excluded.
An empty source tree with no tests passes; untested production files still fail
the per-file coverage thresholds. CI coverage enforcement must be added when CI
is configured.
