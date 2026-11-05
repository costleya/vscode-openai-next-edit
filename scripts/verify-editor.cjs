const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const vsix = process.argv[2];
const cli = process.argv[3] || "code";
if (!vsix || !fs.existsSync(vsix))
  throw new Error("Usage: node scripts/verify-editor.cjs <release.vsix> [code-cli]");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "next-edit-host-"));
const workspace = path.join(root, "workspace");
fs.mkdirSync(workspace);
fs.mkdirSync(path.join(workspace, ".vscode"));
fs.writeFileSync(
  path.join(workspace, ".vscode", "settings.json"),
  JSON.stringify({ "editor.inlineSuggest.enabled": true, "workbench.startupEditor": "none" }),
);
const profile = [
  "--user-data-dir",
  path.join(root, "profile"),
  "--extensions-dir",
  path.join(root, "extensions"),
];
const env = { ...process.env };
delete env.OPENAI_API_KEY;
delete env.ELECTRON_RUN_AS_NODE;
function run(args) {
  const result = spawnSync(cli, [...profile, ...args], { env, encoding: "utf8", timeout: 120000 });
  process.stdout.write(result.stdout || "");
  process.stderr.write(result.stderr || "");
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`VS Code exited with ${result.status}`);
}
console.log(`Editor evidence directory ${root}`);
run(["--install-extension", path.resolve(vsix), "--force"]);
run([
  "--new-window",
  "--wait",
  "--skip-welcome",
  "--skip-release-notes",
  "--disable-workspace-trust",
  `--extensionDevelopmentPath=${path.resolve("fixtures/editor")}`,
  `--extensionTestsPath=${path.resolve("fixtures/editor/run.cjs")}`,
  workspace,
]);
const receipt = path.join(workspace, "receipt.json");
if (!fs.existsSync(receipt)) throw new Error("Extension host did not write its receipt");
const evidence = JSON.parse(fs.readFileSync(receipt, "utf8"));
if (evidence.status !== "passed") throw new Error("Extension host fixture failed");
evidence.vsixSha256 = crypto.createHash("sha256").update(fs.readFileSync(vsix)).digest("hex");
fs.writeFileSync(receipt, JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence, null, 2));
