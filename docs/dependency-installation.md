# Install dependencies

Use Node.js 24. The exact version recorded in `.node-version` is `24.21.0`.
Install the Vite+ CLI using its [installation guide](https://viteplus.dev/guide/).
The project declares pnpm `12.8.1` in `package.json`.

Run these commands from the repository root:

```sh
vp install --frozen-lockfile
vp lint --deny-warnings
vp fmt --check
```

Vite+ invokes pnpm for dependency operations. Commit `package.json` and the
authoritative `pnpm-lock.yaml` together when changing dependencies with
`vp add`, `vp remove`, or `vp update`.

The Codex worktree setup uses the same frozen install command and requires
the Vite+ CLI on its PATH.
