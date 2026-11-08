# Install dependencies

From a clean checkout, use Node.js 24 and pnpm `12.8.1`, as declared in
`package.json`. Make both available on your PATH.

Run these commands from the repository root:

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
```

The Codex worktree setup uses the same frozen install command and requires
Node.js and pnpm on its PATH.
