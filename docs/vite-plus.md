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

Build configuration can be added when the extension source and runtime
requirements are defined.
