import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    // Setup tracks the managed files and blocks in its receipt.
    ignorePatterns: [
      "/.codex/config.toml",
      "/.codex/s-obvious-dev-plugins/state.json",
      "/AGENTS.md",
    ],
  },
  pack: {
    entry: ["src/extension.ts"],
    format: "cjs",
    platform: "node",
    target: "node20",
    outDir: "dist",
    clean: true,
    sourcemap: true,
    deps: { neverBundle: ["vscode"] },
  },
});
