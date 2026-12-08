import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
const archive = process.argv[2];
if (!archive) throw new Error("Usage: node scripts/check-package.ts <archive.vsix>");
const entries = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" }).trim().split("\n");
const parserNotices = ["LICENSE.txt", "ThirdPartyNoticeText.txt"];
const allowed = new Set([
  "[Content_Types].xml",
  "extension.vsixmanifest",
  "extension/package.json",
  "extension/LICENSE.txt",
  "extension/readme.md",
  "extension/dist/extension.cjs",
  ...parserNotices.map((name) => `extension/dist/typescript/${name}`),
]);
for (const name of parserNotices) {
  assert.deepStrictEqual(
    execFileSync("unzip", ["-p", archive, `extension/dist/typescript/${name}`]),
    readFileSync(`node_modules/typescript/${name}`),
  );
}
for (const entry of entries)
  if (!allowed.has(entry)) throw new Error(`Unexpected VSIX entry: ${entry}`);
for (const required of [
  "extension/package.json",
  "extension/LICENSE.txt",
  "extension/dist/extension.cjs",
])
  if (!entries.includes(required)) throw new Error(`Missing VSIX entry: ${required}`);
const manifest = JSON.parse(
  execFileSync("unzip", ["-p", archive, "extension/package.json"], { encoding: "utf8" }),
);
const properties = manifest.contributes?.configuration?.properties;
const sourceManifest = JSON.parse(readFileSync("package.json", "utf8"));
const sourceProperties = sourceManifest.contributes?.configuration?.properties;
assert.deepStrictEqual(
  properties?.["openaiNextEdit.anticipation"],
  sourceProperties?.["openaiNextEdit.anticipation"],
  "Packaged anticipation setting differs from the source manifest",
);
assert.deepStrictEqual(
  properties?.["openaiNextEdit.apiKey"],
  sourceProperties?.["openaiNextEdit.apiKey"],
  "Packaged API key setting differs from the source manifest",
);
console.log(`VSIX allowlist and configuration checks passed (${entries.length} entries)`);
