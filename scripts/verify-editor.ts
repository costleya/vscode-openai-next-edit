import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

const vsix = process.argv[2];
const cli = process.argv[3] || "code";
if (!vsix || !fs.existsSync(vsix))
  throw new Error("Usage: node scripts/verify-editor.ts <release.vsix> [code-cli]");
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
function run(args: string[]): void {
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
  "--enable-proposed-api",
  "costleya.openai-next-edit",
  "--wait",
  "--skip-welcome",
  "--skip-release-notes",
  "--disable-workspace-trust",
  `--extensionDevelopmentPath=${path.resolve("fixtures/editor")}`,
  `--extensionTestsPath=${path.resolve("fixtures/editor/dist/run.cjs")}`,
  workspace,
]);
const receipt = path.join(workspace, "receipt.json");
if (!fs.existsSync(receipt)) throw new Error("Extension host did not write its receipt");
const evidence: unknown = JSON.parse(fs.readFileSync(receipt, "utf8"));
if (
  typeof evidence !== "object" ||
  evidence === null ||
  !("status" in evidence) ||
  evidence.status !== "passed"
)
  throw new Error("Extension host fixture failed");
const result: Record<string, unknown> = { ...evidence };
result.vsixSha256 = crypto.createHash("sha256").update(fs.readFileSync(vsix)).digest("hex");
fs.writeFileSync(receipt, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
