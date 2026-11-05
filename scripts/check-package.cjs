const { execFileSync } = require("node:child_process");
const archive = process.argv[2];
if (!archive) throw new Error("Usage: node scripts/check-package.cjs <archive.vsix>");
const entries = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" }).trim().split("\n");
const allowed = new Set([
  "[Content_Types].xml",
  "extension.vsixmanifest",
  "extension/package.json",
  "extension/LICENSE.txt",
  "extension/readme.md",
  "extension/dist/extension.cjs",
]);
for (const entry of entries)
  if (!allowed.has(entry)) throw new Error(`Unexpected VSIX entry: ${entry}`);
for (const entry of [
  "extension/package.json",
  "extension/LICENSE.txt",
  "extension/readme.md",
  "extension/dist/extension.cjs",
])
  if (!entries.includes(entry)) throw new Error(`Missing VSIX entry: ${entry}`);
console.log("VSIX file list verified");
