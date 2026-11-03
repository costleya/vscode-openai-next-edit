# Vite+ toolchain

Use the Node.js and pnpm versions documented in [Install dependencies](dependency-installation.md).
Run these commands from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm format:check
pnpm build:fixture
```

The Vite+ toolchain workflow runs the same commands. The package manifest pins
Vite+ 1.3.0 so the pnpm scripts resolve the same local executable in
development and CI. Use `pnpm add`, `pnpm remove`, and `pnpm update` for dependency changes
and commit the resulting `pnpm-lock.yaml` with any manifest changes. After
bootstrapping, `pnpm exec vp install --frozen-lockfile` also delegates the
frozen install to the pinned pnpm version. Use `pnpm format` to apply formatting.

Once the extension entry exists at `src/extension.ts`, `pnpm build` produces
`dist/extension.cjs`. Set the extension manifest's `main` to that file and
include it in the package. VS Code supplies the external `vscode` module at
activation time. The build targets Node.js 20, a provisional baseline until
the extension declares its supported VS Code versions. The fixture exercises
the same bundle configuration before product source and packaging metadata
are available.
