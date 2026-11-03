# Install dependencies

From a clean checkout, use Node.js 24. The exact version used by CI is
`24.21.0`, recorded in `.node-version`. Install pnpm `12.8.1`, as declared
in `package.json`, and make it available on your PATH.

Run these commands from the repository root:

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
```

CI and the Codex worktree setup use the same frozen install command. The
Codex setup requires Node.js and pnpm on its PATH.

When intentionally changing dependencies, use pnpm and commit the updated
`package.json` and `pnpm-lock.yaml` together.
