# Contributor setup

The repository uses the s-obvious-dev-plugins workflow for code navigation and
specialist agents. Run setup once per checkout on macOS.

1. Install and enable s-obvious-dev-plugins from a configured Codex
   marketplace. The plugin currently has a personal local registration.
   Contributors installing remotely need access to a configured shared
   marketplace source for the plugin. Check that Homebrew, Node.js 24 or
   later, Git, pnpm, and uv are available.
2. Open the checkout in a fresh Codex session and invoke
   `$s-obvious-dev-setup` for this repository. The setup skill uses the
   installed plugin, previews the changes, and applies repository setup. It
   registers the checkout locally, checks shared tools, and initializes the
   Colgrep index. The first index build may download the model and runtime.
3. Run the repository doctor through the same skill. If running the commands
   directly, set `plugin_root` to the installed plugin directory on your
   machine and run these commands from inside the checkout:

   ```sh
   repo_root="$(git rev-parse --show-toplevel)"
   node "$plugin_root/scripts/cli.mts" setup --repo "$repo_root" --dry-run
   node "$plugin_root/scripts/cli.mts" setup --repo "$repo_root"
   node "$plugin_root/scripts/cli.mts" doctor --repo "$repo_root"
   ```

4. Open a fresh Codex session in the configured checkout and review its
   project and hook trust prompts. Follow [AGENTS.md](AGENTS.md) for navigation
   and use `$s-obvious-dev-workflow` for work that needs specialist routing.

Keep plugin-managed files and the repository receipt together. After upgrading
the plugin, use its setup skill to preview a repository update and run doctor
again. Keep local registration, generated indexes, credentials, and trust
decisions outside the committed configuration.

## Tool availability

Repository doctor checks the installed plugin, shared runtime, managed files,
and Serena launcher configuration. It reports configuration readiness.
Live Serena tools were unavailable in the setup session. Verify the connection
and hook execution after opening a fresh trusted Codex session. Playwright
testing MCP tools were also unavailable and are outside the configured
integrations. Before assigning browser work, check for the testing tools
required by the workflow in the active session.

# Duplication check

Use Vite+ for the repository workflows. After installing dependencies with `vp install`, run the applicable checks with `vp run lint`, `vp run format:check`, and `vp run check`.

Before completing or committing production, infrastructure, operational, dependency, or shared-tooling changes, run:

```sh
vp run duplication
```

The pinned local jscpd detector scans `src/` using mild matching, with a minimum of 5 lines and 50 tokens. Tests, fixtures, stories, generated files (including declaration files), dependencies, and build output are excluded by `.jscpd.json`. An empty production source tree passes. Duplication above 1% or a detector error fails the check and must be resolved.

The command compares clone fingerprints against an ephemeral baseline built from the local `main` ref, which must exist. Report each new clone advisory to the owner for refactoring or an explanation of intentional repetition; advisories do not change the detector's pass/fail result. Documentation-only and agent-policy-only changes may skip this check.

The console reporter does not persist a source report. This is a required contributor and agent engineering check. It does not install a commit hook or add a CI workflow.
