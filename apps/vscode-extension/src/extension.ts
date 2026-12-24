import * as vscode from "vscode";
import { CollaboratorsView } from "./collaboratorsView.js";
import { SessionController } from "./session.js";
import { StatusBarController } from "./statusBar.js";

export function activate(context: vscode.ExtensionContext): void {
  const statusBar = new StatusBarController();
  const collaboratorsView = new CollaboratorsView();
  const sessions = new SessionController(context, statusBar, collaboratorsView);

  context.subscriptions.push(
    statusBar,
    collaboratorsView,
    sessions,
    vscode.window.registerTreeDataProvider(
      "codesync.collaborators",
      collaboratorsView
    ),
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
    ),
    vscode.commands.registerCommand("codesync.startProjectSession", () =>
      sessions.startProject()
    ),
    vscode.commands.registerCommand("codesync.joinProjectSession", () =>
      sessions.joinProject()
    ),
    vscode.commands.registerCommand("codesync.leaveProjectSession", () =>
      sessions.leaveProject()
    ),
    vscode.commands.registerCommand("codesync.copyProjectSessionId", () =>
      sessions.copyProjectSessionId()
    )
  );
}

export function deactivate(): void {
  // SessionController is disposed through context.subscriptions.
}
