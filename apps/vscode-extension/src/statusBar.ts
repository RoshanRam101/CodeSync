import * as vscode from "vscode";

export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private status: ConnectionStatus = "disconnected";
  private sessionId: string | undefined;
  private message: string | undefined;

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
    this.render();
  }

  reset(): void {
    this.status = "disconnected";
    this.sessionId = undefined;
    this.message = undefined;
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
        this.item.tooltip = "Connecting to the CodeSync server";
        break;
      case "connected":
        this.item.text = `$(radio-tower) CodeSync${session}`;
        this.item.tooltip = this.message
          ? this.message
          : `Connected to session ${this.sessionId ?? ""}`;
        break;
      case "error":
        this.item.text = `$(error) CodeSync${session}`;
        this.item.tooltip = this.message ?? "CodeSync connection error";
        break;
      default:
        this.item.text = "$(circle-slash) CodeSync";
        this.item.tooltip =
          "CodeSync is idle. Start or join a collaboration session.";
    }
  }
}
