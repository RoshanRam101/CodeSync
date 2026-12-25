import {
  formatProjectStats,
  formatTreeDiff,
  type ConflictChoice,
  type JoinMode,
  type ProjectStats,
  type SnapshotEntry,
  type TreeDiff
} from "@codesync/shared";
import * as vscode from "vscode";

export async function pickJoinMode(
  sessionId: string,
  stats: ProjectStats
): Promise<JoinMode | undefined> {
  const intro = await vscode.window.showInformationMessage(
    `Join CodeSync project ${sessionId}?\n${formatProjectStats(stats)}\n\nThe default is a virtual workspace. Your currently open folder is not modified unless you later choose a local copy or an existing-folder sync.`,
    { modal: true },
    "Choose join mode"
  );
  if (intro !== "Choose join mode") {
    return undefined;
  }

  const picked = await vscode.window.showQuickPick(
    [
      {
        label: "$(cloud) Open Virtual Workspace",
        description: "Default — does not modify local files",
        detail:
          "Collaborate on the shared project without modifying your local files.",
        mode: "virtual" as const
      },
      {
        label: "$(desktop-download) Create Local Copy",
        description: "New empty folder, then live-sync that copy",
        detail:
          "Download the shared project into a new folder and collaborate from that copy.",
        mode: "checkout" as const
      },
      {
        label: "$(git-compare) Sync Existing Folder",
        description: "Review differences before writing",
        detail:
          "Compare the shared project with a selected local folder and approve changes before synchronizing.",
        mode: "sync-folder" as const
      }
    ],
    {
      title: `Join ${sessionId}`,
      placeHolder: "Cancel leaves your local files unchanged.",
      ignoreFocusOut: true
    }
  );
  return picked?.mode;
}

export async function pickEmptyDestination(
  title: string
): Promise<vscode.Uri | undefined> {
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: title,
    defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri
  });
  return picked?.[0];
}

export async function confirmTransfer(
  action: string,
  stats: ProjectStats
): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    `${action}\n${formatProjectStats(stats)}\n\nOnly eligible text files are copied. Binary files, secrets, node_modules, and files over 512 KB are skipped. This copy can still be changed by collaborators if live sync is enabled afterward.`,
    { modal: true },
    "Continue"
  );
  return choice === "Continue";
}

export async function reviewSyncFolder(
  dest: vscode.Uri,
  diff: TreeDiff,
  snapshot: readonly SnapshotEntry[]
): Promise<Map<string, ConflictChoice> | undefined> {
  const summary = await vscode.window.showWarningMessage(
    `Compare ${dest.fsPath} with the shared project?\n\n${formatTreeDiff(diff)}\n\nLocal-only files are kept and are not published. Cancel leaves this folder untouched.`,
    { modal: true },
    "Review conflicts",
    "Keep local conflicts, add missing shared files",
    "Use shared files for conflicts (backed up)"
  );
  if (!summary) {
    return undefined;
  }

  const choices = new Map<string, ConflictChoice>();
  if (summary === "Keep local conflicts, add missing shared files") {
    for (const item of diff.changed) {
      choices.set(item.path, "keep-local");
    }
    return choices;
  }
  if (summary === "Use shared files for conflicts (backed up)") {
    for (const item of diff.changed) {
      choices.set(item.path, "use-shared");
    }
    return choices;
  }

  for (const item of diff.changed) {
    const shared = snapshot.find((entry) => entry.path === item.path)?.content ?? "";
    const pick = await vscode.window.showWarningMessage(
      `${item.path} differs from the shared project.`,
      { modal: true },
      "Keep local",
      "Use shared",
      "Compare",
      "Cancel"
    );
    if (!pick || pick === "Cancel") {
      return undefined;
    }
    if (pick === "Compare") {
      const localUri = vscode.Uri.joinPath(dest, ...item.path.split("/"));
      const sharedDoc = await vscode.workspace.openTextDocument({
        content: shared,
        language: languageFor(item.path)
      });
      await vscode.commands.executeCommand(
        "vscode.diff",
        localUri,
        sharedDoc.uri,
        `${item.path}: local ↔ shared`
      );
      const after = await vscode.window.showWarningMessage(
        `After comparing ${item.path}, which version should this folder keep?`,
        { modal: true },
        "Keep local",
        "Use shared",
        "Cancel"
      );
      if (!after || after === "Cancel") {
        return undefined;
      }
      choices.set(item.path, after === "Use shared" ? "use-shared" : "keep-local");
      continue;
    }
    choices.set(item.path, pick === "Use shared" ? "use-shared" : "keep-local");
  }
  return choices;
}

function languageFor(relativePath: string): string {
  if (relativePath.endsWith(".ts") || relativePath.endsWith(".tsx")) {
    return "typescript";
  }
  if (relativePath.endsWith(".js") || relativePath.endsWith(".jsx")) {
    return "javascript";
  }
  if (relativePath.endsWith(".json")) {
    return "json";
  }
  if (relativePath.endsWith(".md")) {
    return "markdown";
  }
  return "plaintext";
}

