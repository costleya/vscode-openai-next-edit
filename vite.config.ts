import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/extension.ts"],
    format: "cjs",
    deps: { neverBundle: ["vscode"], alwaysBundle: ["@streamparser/json", "typescript"] },
  },
  test: {
    globalSetup: ["test/fixtures/faker-setup.ts"],
    include: ["test/**/*.test.ts", "benchmarks/**/*.test.mjs"],
    passWithNoTests: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
      exclude: ["src/**/*.d.{ts,mts,cts}", "src/**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
      thresholds: { perFile: true, lines: 100, branches: 100 },
    },
  },
  fmt: {
    // Setup tracks the managed files and blocks in its receipt.
    ignorePatterns: [
      "/.codex/config.toml",
      "/.codex/s-obvious-dev-plugins/state.json",
      "/AGENTS.md",
    ],
  },
});
