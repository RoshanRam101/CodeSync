import type { AccessRole } from "@codesync/shared";
import type { CollaboratorAwareness } from "@codesync/shared";
import * as vscode from "vscode";
import type { AccessRosterEntry, AccessSnapshot } from "./accessController.js";
import type { ConnectionStatus } from "./statusBar.js";

export interface PresenceSnapshot {
  sessionId?: string;
  status: ConnectionStatus;
  localName?: string;
  localColor?: string;
  remotes: CollaboratorAwareness[];
  fingerprint?: string;
  accessRole?: AccessRole;
  accessStatus?: AccessSnapshot["status"];
  pending?: AccessRosterEntry[];
}

class CollaboratorItem extends vscode.TreeItem {
  constructor(
    label: string,
    description: string,
    colorHex: string | undefined,
    tooltip: string
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.tooltip = tooltip;
    this.iconPath = new vscode.ThemeIcon("account");
    if (colorHex) {
      this.description = `${dotFor(colorHex)} ${description}`.trim();
    }
  }
}

export class CollaboratorsView
  implements vscode.TreeDataProvider<CollaboratorItem>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<
    CollaboratorItem | undefined | void
  >();
  readonly onDidChangeTreeData = this.emitter.event;
  private snapshot: PresenceSnapshot = {
    status: "disconnected",
    remotes: []
  };

  setSnapshot(snapshot: PresenceSnapshot): void {
    this.snapshot = snapshot;
    this.emitter.fire();
  }

  reset(): void {
    this.setSnapshot({ status: "disconnected", remotes: [] });
  }

  getTreeItem(element: CollaboratorItem): vscode.TreeItem {
    return element;
  }

  getChildren(): CollaboratorItem[] {
    const { sessionId, status, localName, localColor, remotes } = this.snapshot;
    if (!sessionId) {
      return [
        new CollaboratorItem(
          "No active session",
          "",
          undefined,
          "Start or join a CodeSync session to see collaborators."
        )
      ];
    }

    const items: CollaboratorItem[] = [
      new CollaboratorItem(
        statusLabel(status, sessionId),
        `${1 + (status === "connected" ? remotes.length : 0)} connected`,
        undefined,
        this.statusTooltip()
      )
    ];

    if (localName) {
      const you =
        this.snapshot.accessRole === "host"
          ? "you · host"
          : this.snapshot.accessStatus === "pending"
            ? "you · waiting for approval"
            : "you";
      items.push(
        new CollaboratorItem(
          localName,
          you,
          localColor,
          `${localName} (${you})\nFingerprint: ${this.snapshot.fingerprint ?? "unknown"}\n${localColor ?? ""}`.trim()
        )
      );
    }

    if (this.snapshot.fingerprint) {
      items.push(
        new CollaboratorItem(
          `Fingerprint ${this.snapshot.fingerprint}`,
          this.snapshot.accessRole ?? this.snapshot.accessStatus ?? "",
          undefined,
          `This device's cryptographic fingerprint.\nDisplay names are not identity.\n${this.snapshot.fingerprint}`
        )
      );
    }

    for (const pending of this.snapshot.pending ?? []) {
      const item = new CollaboratorItem(
        pending.displayName,
        `pending · ${pending.fingerprint}`,
        undefined,
        `${pending.displayName} is waiting for host approval.\nFingerprint: ${pending.fingerprint}\nA fingerprint identifies a device key, not a person.`
      );
      if (this.snapshot.accessRole === "host") {
        item.command = {
          command: "codesync.approveParticipant",
          title: "Approve participant",
          arguments: [pending.participantId]
        };
      }
      items.push(item);
    }

    if (status !== "connected") {
      return items;
    }

    for (const remote of remotes) {
      const selection =
        remote.selection && remote.selection.anchor !== remote.selection.head
          ? "selecting"
          : "present";
      items.push(
        new CollaboratorItem(
          remote.user.name,
          selection,
          remote.user.color,
          `${remote.user.name}\n${remote.user.color}`
        )
      );
    }

    return items;
  }

  dispose(): void {
    this.emitter.dispose();
  }

  private statusTooltip(): string {
    const count =
      this.snapshot.status === "connected"
        ? 1 + this.snapshot.remotes.length
        : 0;
    return [
      this.snapshot.sessionId
        ? `Session ${this.snapshot.sessionId}`
        : "No session",
      statusLabel(this.snapshot.status, this.snapshot.sessionId),
      count > 0 ? `${count} collaborator${count === 1 ? "" : "s"}` : ""
    ]
      .filter(Boolean)
      .join("\n");
  }
}

function statusLabel(status: ConnectionStatus, sessionId?: string): string {
  const session = sessionId ?? "session";
  switch (status) {
    case "connecting":
      return `Connecting · ${session}`;
    case "reconnecting":
      return `Reconnecting · ${session}`;
    case "connected":
      return `Connected · ${session}`;
    case "error":
      return `Disconnected · ${session}`;
    default:
      return "Session ended";
  }
}

function dotFor(_colorHex: string): string {
  return "●";
}
