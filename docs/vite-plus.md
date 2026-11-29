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

### Generated test data

Use Faker by default for incidental test data, including request inputs and mock
responses. Each test run draws and prints a fresh seed, both locally and in CI.
Create a fresh generator with `createTestFaker` and a descriptive fixture name
so its values depend on the run seed and fixture name, independent of test order.
When checking that a value passes through unchanged, use the same generated
value in the fixture and the assertion. When checking a
transformation, calculate the expected result from the generated input and the
contract. For an operation that adds two, generate a number and expect that
number plus two. For a text limit, generate the payload at an explicit length
such as one character over the limit and assert the rejection.

Keep values that define the behavior under test explicit, including invalid
offsets, Unicode boundaries, versions, and timing. If you generate dates relative
to the present, pass a fixed reference date too.

To reproduce a failure, use the same revision, install from the lockfile with
`vp install --frozen-lockfile`, and copy the seed from the failing run. For example,
if the log showed `FAKER_SEED=123456`, rerun the test file with:

```sh
FAKER_SEED=123456 vp test run test/completion.test.ts
```

Add `-t '<test name>'` to replay a single case. Keep the fixture name and generator
calls unchanged when replaying. Watch mode keeps its seed for the session, so
restart the watcher to exercise a fresh set of values.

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
