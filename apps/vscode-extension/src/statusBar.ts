import * as vscode from "vscode";

export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "error";

export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private status: ConnectionStatus = "disconnected";
  private sessionId: string | undefined;
  private message: string | undefined;
  private collaboratorCount = 0;
  private protectionEnabled = false;
  private lockCount = 0;

  constructor() {
    this.item = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      50
    );
    this.item.command = "codesync.copySessionId";
    this.item.show();
    this.render();
  }

  setState(update: {
    status?: ConnectionStatus;
    sessionId?: string;
    message?: string;
    collaboratorCount?: number;
    protectionEnabled?: boolean;
    lockCount?: number;
  }): void {
    if (update.status) {
      this.status = update.status;
    }
    if (update.sessionId !== undefined) {
      this.sessionId = update.sessionId || undefined;
    }
    if (update.message !== undefined) {
      this.message = update.message || undefined;
    }
    if (update.collaboratorCount !== undefined) {
      this.collaboratorCount = update.collaboratorCount;
    }
    if (update.protectionEnabled !== undefined) {
      this.protectionEnabled = update.protectionEnabled;
    }
    if (update.lockCount !== undefined) {
      this.lockCount = update.lockCount;
    }
    this.render();
  }

  reset(message = "Session ended"): void {
    this.status = "disconnected";
    this.sessionId = undefined;
    this.message = message;
    this.collaboratorCount = 0;
    this.protectionEnabled = false;
    this.lockCount = 0;
    this.render();
  }

  dispose(): void {
    this.item.dispose();
  }

  private render(): void {
    const session = this.sessionId ? ` ${this.sessionId}` : "";
    switch (this.status) {
      case "connecting":
        this.item.text = `$(sync~spin) CodeSync${session}`;
        this.item.tooltip = this.message ?? "Connecting to the CodeSync server";
        break;
      case "reconnecting":
        this.item.text = `$(sync~spin) CodeSync${session}`;
        this.item.tooltip =
          this.message ?? "Reconnecting — document and presence will restore";
        break;
      case "connected": {
        const count =
          this.collaboratorCount > 0 ? ` · ${this.collaboratorCount}` : "";
        const lock = this.protectionEnabled
          ? this.lockCount > 0
            ? ` $(lock) ${this.lockCount}`
            : " $(lock)"
          : "";
        this.item.text = `$(radio-tower) CodeSync${session}${count}${lock}`;
        this.item.tooltip = [
          this.message
            ? this.message
            : `Connected to session ${this.sessionId ?? ""}`,
          this.protectionEnabled
            ? `Protected editing on${this.lockCount > 0 ? ` · ${this.lockCount} lock${this.lockCount === 1 ? "" : "s"}` : ""}`
            : "Protected editing off"
        ].join("\n");
        break;
      }
      case "error":
        this.item.text = `$(error) CodeSync${session}`;
        this.item.tooltip = this.message ?? "CodeSync connection error";
        break;
      default:
        this.item.text = "$(circle-slash) CodeSync";
        this.item.tooltip =
          this.message ??
          "CodeSync is idle. Start or join a collaboration session.";
    }
  }
}
