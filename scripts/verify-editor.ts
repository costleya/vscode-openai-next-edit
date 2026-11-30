import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as net from "node:net";

const vsix = process.argv[2];
const cli = process.argv[3] || "code";
if (!vsix || !fs.existsSync(vsix))
  throw new Error("Usage: node scripts/verify-editor.ts <release.vsix> [code-cli]");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "next-edit-host-"));
const workspace = path.join(root, "workspace");
fs.mkdirSync(workspace);
fs.writeFileSync(path.join(workspace, ".next-edit-fixture"), "controlled-editor-fixture-v1");
const userSettingsDirectory = path.join(root, "profile", "User");
fs.mkdirSync(userSettingsDirectory, { recursive: true });
fs.writeFileSync(
  path.join(userSettingsDirectory, "settings.json"),
  JSON.stringify({ "nextEditEditorFixture.disposableProfile": true }),
);
fs.mkdirSync(path.join(workspace, ".vscode"));
fs.writeFileSync(
  path.join(workspace, ".vscode", "settings.json"),
  JSON.stringify({
    "openaiNextEdit.anticipation": false,
    "editor.inlineSuggest.enabled": true,
    "security.workspace.trust.enabled": false,
    "workbench.startupEditor": "none",
    "openaiNextEdit.requestTimeoutMs": 300000,
  }),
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
function run(args: string[], timeout: number): void {
  const result = spawnSync(cli, [...profile, ...args], { env, encoding: "utf8", timeout });
  process.stdout.write(result.stdout || "");
  process.stderr.write(result.stderr || "");
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`VS Code exited with ${result.status}`);
}
console.log(`Editor evidence directory ${root}`);
run(["--install-extension", path.resolve(vsix), "--force"], 120000);
let driver: ReturnType<typeof spawn> | undefined;
let debuggingArgs: string[] = [];
if (process.env.NEXT_EDIT_STREAM_EDITOR === "1") {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No loopback debugging port");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  debuggingArgs = [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"];
  driver = spawn(
    process.execPath,
    [path.resolve("scripts/stream-editor-driver.ts"), workspace, String(port)],
    { stdio: "inherit" },
  );
}
try {
  run(
    [
      "--new-window",
      "--wait",
      "--verbose",
      "--skip-welcome",
      "--skip-release-notes",
      "--disable-workspace-trust",
      ...debuggingArgs,
      "--enable-proposed-api",
      "costleya.openai-next-edit",
      "--enable-proposed-api",
      "costleya.next-edit-editor-fixture",
      `--extensionDevelopmentPath=${path.resolve("fixtures/editor")}`,
      `--extensionTestsPath=${path.resolve(process.env.NEXT_EDIT_STREAM_EDITOR === "1" ? "fixtures/editor/dist/stream-run.cjs" : "fixtures/editor/dist/run.cjs")}`,
      workspace,
    ],
    process.env.NEXT_EDIT_VISUAL === "1" || process.env.NEXT_EDIT_STREAM_EDITOR === "1"
      ? 900000
      : 180000,
  );
} finally {
  driver?.kill();
}
const receipt = path.join(workspace, "receipt.json");
if (!fs.existsSync(receipt)) throw new Error("Actual extension host did not write its receipt");
const evidence = JSON.parse(fs.readFileSync(receipt, "utf8"));
if (evidence.status !== "passed") throw new Error("Actual extension host fixture failed");
evidence.vsixSha256 = crypto.createHash("sha256").update(fs.readFileSync(vsix)).digest("hex");
fs.writeFileSync(receipt, JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence, null, 2));
