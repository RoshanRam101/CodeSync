import type { LockView } from "@codesync/shared";
import * as vscode from "vscode";
import type { ProtectionSnapshot } from "./protection.js";

class LockItem extends vscode.TreeItem {
  constructor(
    label: string,
    description: string,
    tooltip: string,
    icon: string
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.tooltip = tooltip;
    this.iconPath = new vscode.ThemeIcon(icon);
  }
}

export class LocksView implements vscode.TreeDataProvider<LockItem>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<LockItem | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private snapshot: ProtectionSnapshot = {
    protectionEnabled: false,
    locks: [],
    leaseMs: 45_000,
    renewMs: 15_000,
    now: Date.now()
  };
  private sessionId: string | undefined;
  private pathFor: (fileId: string) => string = (fileId) => fileId;

  setSnapshot(
    snapshot: ProtectionSnapshot,
    sessionId: string | undefined,
    pathFor: (fileId: string) => string
  ): void {
    this.snapshot = snapshot;
    this.sessionId = sessionId;
    this.pathFor = pathFor;
    this.emitter.fire();
  }

  reset(): void {
    this.setSnapshot(
      {
        protectionEnabled: false,
        locks: [],
        leaseMs: 45_000,
        renewMs: 15_000,
        now: Date.now()
      },
      undefined,
      (fileId) => fileId
    );
  }

  getTreeItem(element: LockItem): vscode.TreeItem {
    return element;
  }

  getChildren(): LockItem[] {
    if (!this.sessionId) {
      return [
        new LockItem(
          "No active session",
          "",
          "Start or join a CodeSync session to use protected editing.",
          "circle-slash"
        )
      ];
    }

    const items: LockItem[] = [
      new LockItem(
        this.snapshot.protectionEnabled
          ? "Protected editing on"
          : "Protected editing off",
        this.snapshot.protectionEnabled
          ? `${this.snapshot.locks.length} lock${this.snapshot.locks.length === 1 ? "" : "s"}`
          : "unrestricted Yjs",
        this.snapshot.protectionEnabled
          ? "Session-wide locks are enforced by the server."
          : "Anyone can edit. Enable Protected Editing from the command palette.",
        this.snapshot.protectionEnabled ? "lock" : "unlock"
      )
    ];

    if (!this.snapshot.protectionEnabled) {
      return items;
    }

    if (this.snapshot.locks.length === 0) {
      items.push(
        new LockItem(
          "No active locks",
          "",
          "Lock the current file or selected lines from the command palette.",
          "info"
        )
      );
      return items;
    }

    for (const lock of this.snapshot.locks) {
      items.push(this.lockItem(lock));
    }
    return items;
  }

  dispose(): void {
    this.emitter.dispose();
  }

  private lockItem(lock: LockView): LockItem {
    const path = this.pathFor(lock.fileId);
    const remaining = Math.max(0, lock.expiresAt - Date.now());
    const seconds = Math.max(1, Math.round(remaining / 1000));
    const mine = lock.ownerId;
    return new LockItem(
      path,
      `${lock.kind} · ${lock.ownerName} · ${seconds}s`,
      [
        lock.kind === "file" ? "Whole-file lock" : "Range lock",
        `Owner ${lock.ownerName} (${mine})`,
        `Expires in ${seconds}s`
      ].join("\n"),
      lock.kind === "file" ? "file" : "symbol-ruler"
    );
  }
}
