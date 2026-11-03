# Install dependencies

Use Node.js 24.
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

## Repository conventions

Run `vp run check` after installing dependencies. It validates `konsistent.json`
and checks that the root dependency files exist and alternative package-manager
lockfiles are absent.

Keep the `packageManager` and `engines.pnpm` declarations in `package.json`
aligned when upgrading pnpm. These values are conventions for reviewers:
Konsistent's current predicates do not validate package.json properties.

To change an enforced convention, edit `konsistent.json` using the predicates
in [Konsistent's reference](https://github.com/vercel-labs/konsistent/blob/main/docs/reference/predicates.md),
then run `vp run check`. Check that a representative violation fails and restore
the file before committing. Update this documentation when the rules change.
