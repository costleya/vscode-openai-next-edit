import * as vscode from "vscode";
import { message } from "./message";

export function activate() {
  return vscode.window.showInformationMessage(message);
}

export function deactivate() {}
