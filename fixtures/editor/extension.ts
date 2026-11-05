import * as vscode from "vscode";

export function activate(context: vscode.ExtensionContext): void {
  let activeRun: Promise<void> | undefined;
  context.subscriptions.push(
    vscode.commands.registerCommand("nextEditEditorFixture.run", () => {
      if (!activeRun) {
        activeRun = import("./run.js")
          .then(({ run }) => run())
          .finally(() => {
            activeRun = undefined;
          });
      }
      return activeRun;
    }),
  );
}
