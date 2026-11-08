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
});
