import * as vscode from "vscode";
import { SessionController } from "./session.js";
import { StatusBarController } from "./statusBar.js";

export function activate(context: vscode.ExtensionContext): void {
  const statusBar = new StatusBarController();
  const sessions = new SessionController(context, statusBar);

  context.subscriptions.push(
    statusBar,
    sessions,
    vscode.commands.registerCommand("codesync.startSession", () =>
      sessions.start()
    ),
    vscode.commands.registerCommand("codesync.joinSession", () =>
      sessions.join()
    ),
    vscode.commands.registerCommand("codesync.leaveSession", () =>
      sessions.leave()
    ),
    vscode.commands.registerCommand("codesync.copySessionId", () =>
      sessions.copySessionId()
    )
  );
}

export function deactivate(): void {
  // SessionController is disposed through context.subscriptions.
}
