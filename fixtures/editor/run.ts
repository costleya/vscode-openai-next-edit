import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { withFixtureSetup } from "./checks/fixture-setup.js";
import { runSessionFixture } from "./checks/session-fixture.js";

export async function run(): Promise<void> {
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(workspace, "Installed checks require a disposable fixture workspace");
  assert.equal(
    fs.readFileSync(path.join(workspace, ".next-edit-fixture"), "utf8"),
    "controlled-editor-fixture-v1",
    "Installed checks require a prepared disposable fixture workspace",
  );
  assert.equal(
    vscode.workspace.getConfiguration("nextEditEditorFixture").inspect("disposableProfile")
      ?.globalValue,
    true,
    "Installed checks require an opted-in disposable profile",
  );
  assert.equal(
    vscode.workspace.getConfiguration("openaiNextEdit").get("anticipation", false),
    false,
    "Installed checks require anticipation to be disabled",
  );
  const previousEnvironmentKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fixture-only-no-network";
  let receipt;
  try {
    receipt = await withFixtureSetup(workspace, async (setup) => {
      const requests = await runSessionFixture(setup);
      return {
        status: "passed",
        editor: vscode.version,
        extensionId: setup.extension.id,
        extensionVersion: setup.extension.packageJSON.version,
        requests,
        observations: setup.observations,
      };
    });
  } catch (error) {
    fs.writeFileSync(
      path.join(workspace, "receipt.json"),
      JSON.stringify(
        { status: "failed", error: error instanceof Error ? error.stack : String(error) },
        null,
        2,
      ),
    );
    throw error;
  } finally {
    if (process.env.OPENAI_API_KEY === "fixture-only-no-network") {
      if (previousEnvironmentKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previousEnvironmentKey;
    }
  }
  fs.writeFileSync(path.join(workspace, "receipt.json"), JSON.stringify(receipt, null, 2));
}
