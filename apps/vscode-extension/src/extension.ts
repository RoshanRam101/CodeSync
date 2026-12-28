import * as vscode from "vscode";
import { CollaboratorsView } from "./collaboratorsView.js";
import { LocksView } from "./locksView.js";
import { SessionController } from "./session.js";
import { StatusBarController } from "./statusBar.js";
import { CodeSyncFileSystem } from "./virtualFs.js";

let sessions: SessionController | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const virtualFs = new CodeSyncFileSystem();
  virtualFs.markPendingFromWorkspace();
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider("codesync", virtualFs, {
      isCaseSensitive: true,
      isReadonly: false
    })
  );

  const statusBar = new StatusBarController();
  const collaboratorsView = new CollaboratorsView();
  const locksView = new LocksView();
  sessions = new SessionController(
    context,
    statusBar,
    collaboratorsView,
    locksView
  );
  sessions.setFileSystem(virtualFs);
  void sessions.restoreProjectIfNeeded();

  context.subscriptions.push(
    statusBar,
    collaboratorsView,
    locksView,
    virtualFs,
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
    ),
    vscode.commands.registerCommand("codesync.exportProject", () =>
      sessions.exportProject()
    ),
    vscode.commands.registerCommand("codesync.copyInvitation", () =>
      sessions.copyInvitation()
    ),
    vscode.commands.registerCommand("codesync.rotateInvitation", () =>
      sessions.rotateInvitation()
    ),
    vscode.commands.registerCommand("codesync.showFingerprint", () =>
      sessions.showFingerprint()
    ),
    vscode.commands.registerCommand(
      "codesync.approveParticipant",
      (participantId?: string) => sessions.approveParticipant(participantId)
    ),
    vscode.commands.registerCommand(
      "codesync.denyParticipant",
      (participantId?: string) => sessions.denyParticipant(participantId)
    ),
    vscode.commands.registerCommand(
      "codesync.revokeParticipant",
      (participantId?: string) => sessions.revokeParticipant(participantId)
    )
  );
}

export function deactivate(): Thenable<void> | undefined {
  // Flush accepted remote disk writes, then leave the codesync:// folder
  // in place so a multi-root reload can reconnect.
  return sessions?.shutdown();
}
