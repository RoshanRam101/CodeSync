import * as vscode from "vscode";
import { CollaboratorsView } from "./collaboratorsView.js";
import { LocksView } from "./locksView.js";
import { SessionController } from "./session.js";
import { StatusBarController } from "./statusBar.js";

export function activate(context: vscode.ExtensionContext): void {
  const statusBar = new StatusBarController();
  const collaboratorsView = new CollaboratorsView();
  const locksView = new LocksView();
  const sessions = new SessionController(
    context,
    statusBar,
    collaboratorsView,
    locksView
  );

  context.subscriptions.push(
    statusBar,
    collaboratorsView,
    locksView,
    sessions,
    vscode.window.registerTreeDataProvider(
      "codesync.collaborators",
      collaboratorsView
    ),
    vscode.window.registerTreeDataProvider("codesync.locks", locksView),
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
    ),
    vscode.commands.registerCommand("codesync.enableProtectedEditing", () =>
      sessions.enableProtectedEditing()
    ),
    vscode.commands.registerCommand("codesync.disableProtectedEditing", () =>
      sessions.disableProtectedEditing()
    ),
    vscode.commands.registerCommand("codesync.lockCurrentFile", () =>
      sessions.lockCurrentFile()
    ),
    vscode.commands.registerCommand("codesync.lockSelectedLines", () =>
      sessions.lockSelectedLines()
    ),
    vscode.commands.registerCommand("codesync.unlockMyFile", () =>
      sessions.unlockMyFile()
    ),
    vscode.commands.registerCommand("codesync.unlockMySelection", () =>
      sessions.unlockMySelection()
    ),
    vscode.commands.registerCommand("codesync.showActiveLocks", () =>
      sessions.showActiveLocks()
    )
  );
}

export function deactivate(): void {
  // SessionController is disposed through context.subscriptions.
}
