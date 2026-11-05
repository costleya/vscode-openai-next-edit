import * as vscode from "vscode";
import { createSession } from "./platform/session";
import type { SessionDependencies } from "./shared/contracts";

let session: ReturnType<typeof createSession> | undefined;
export function createExtensionSession(
  api: typeof vscode,
  context: Pick<vscode.ExtensionContext, "subscriptions" | "workspaceState">,
  dependencies: SessionDependencies = {},
) {
  return createSession(api, context, dependencies);
}
export function activate(context: vscode.ExtensionContext) {
  session?.dispose();
  session = createExtensionSession(vscode, context);
  return session;
}
export function deactivate() {
  session?.dispose();
  session = undefined;
}
