import {
  YTEXT_FIELD,
  generateSessionId,
  isValidSessionId,
  normalizeSessionId,
  roomNameForSession
} from "@codesync/shared";
import * as vscode from "vscode";
import WebSocket from "ws";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import { getServerUrl, presenceForName, resolveDisplayName } from "./config.js";
import { DocumentBinding } from "./documentBinding.js";
import { StatusBarController } from "./statusBar.js";

interface ActiveSession {
  sessionId: string;
  serverUrl: string;
  documentUri: vscode.Uri;
  ydoc: Y.Doc;
  provider: WebsocketProvider;
  binding: DocumentBinding;
}

export class SessionController implements vscode.Disposable {
  private session: ActiveSession | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly statusBar: StatusBarController
  ) {
    this.disposables.push(
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (
          !this.session ||
          document.uri.toString() !== this.session.documentUri.toString()
        ) {
          return;
        }
        const stillOpen = vscode.workspace.textDocuments.some(
          (open) => open.uri.toString() === document.uri.toString()
        );
        if (stillOpen) {
          return;
        }
        void vscode.window.showInformationMessage(
          "CodeSync left the session because the shared document was closed."
        );
        this.leave("Document closed");
      })
    );
  }

  get sessionId(): string | undefined {
    return this.session?.sessionId;
  }

  async start(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      await vscode.window.showErrorMessage(
        "Open a file before starting a CodeSync session."
      );
      return;
    }

    if (!(await this.confirmLeaveExisting())) {
      return;
    }

    const displayName = await resolveDisplayName(this.context);
    if (!displayName) {
      return;
    }

    const sessionId = generateSessionId();
    await this.connect({
      sessionId,
      editor,
      displayName,
      seedIfEmpty: true
    });

    await vscode.env.clipboard.writeText(sessionId);
    const copyAgain = "Copy Session ID";
    const choice = await vscode.window.showInformationMessage(
      `CodeSync session ${sessionId} started. The ID is on your clipboard — share it with collaborators.`,
      copyAgain
    );
    if (choice === copyAgain) {
      await vscode.env.clipboard.writeText(sessionId);
    }
  }

  async join(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      await vscode.window.showErrorMessage(
        "Open a file before joining a CodeSync session."
      );
      return;
    }

    if (!(await this.confirmLeaveExisting())) {
      return;
    }

    const sessionId = await vscode.window.showInputBox({
      prompt: "Enter the CodeSync session ID",
      ignoreFocusOut: true,
      validateInput: (value) =>
        isValidSessionId(value) ? undefined : "Use 3–64 letters, numbers, _ or -"
    });
    if (!sessionId) {
      return;
    }

    const displayName = await resolveDisplayName(this.context);
    if (!displayName) {
      return;
    }

    const proceed = await vscode.window.showWarningMessage(
      "Joining will replace this editor with the shared document if the session already has content. Continue?",
      { modal: true },
      "Join"
    );
    if (proceed !== "Join") {
      return;
    }

    await this.connect({
      sessionId: normalizeSessionId(sessionId),
      editor,
      displayName,
      seedIfEmpty: true
    });
  }

  async copySessionId(): Promise<void> {
    if (!this.session) {
      await vscode.window.showInformationMessage(
        "No active CodeSync session. Start or join one first."
      );
      return;
    }
    await vscode.env.clipboard.writeText(this.session.sessionId);
    await vscode.window.showInformationMessage(
      `Copied session ID ${this.session.sessionId}`
    );
  }

  async leave(reason?: string): Promise<void> {
    const current = this.session;
    this.session = undefined;
    if (!current) {
      this.statusBar.reset();
      return;
    }

    current.binding.dispose();
    current.provider.destroy();
    current.ydoc.destroy();
    this.statusBar.reset();
    if (!reason) {
      await vscode.window.showInformationMessage(
        `Left CodeSync session ${current.sessionId}.`
      );
    }
  }

  dispose(): void {
    void this.leave();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private async confirmLeaveExisting(): Promise<boolean> {
    if (!this.session) {
      return true;
    }
    const choice = await vscode.window.showWarningMessage(
      `Leave session ${this.session.sessionId} and start a new one?`,
      { modal: true },
      "Leave and continue"
    );
    if (choice !== "Leave and continue") {
      return false;
    }
    await this.leave("Switching sessions");
    return true;
  }

  private async connect(options: {
    sessionId: string;
    editor: vscode.TextEditor;
    displayName: string;
    seedIfEmpty: boolean;
  }): Promise<void> {
    const serverUrl = getServerUrl();
    const roomName = roomNameForSession(options.sessionId);
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText(YTEXT_FIELD);
    const binding = new DocumentBinding(options.editor.document.uri, ydoc, ytext);
    // The Y.Doc lives until leave(). A dropped WebSocket does not destroy it,
    // so local edits made while disconnected remain CRDT operations and merge
    // on reconnect. Leave + rejoin is a new Y.Doc; stale file text then yields
    // to persisted shared state instead of being merged.

    this.statusBar.setState({
      status: "connecting",
      sessionId: options.sessionId,
      message: `Connecting to ${serverUrl}`
    });

    const provider = new WebsocketProvider(serverUrl, roomName, ydoc, {
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      disableBc: true
    });

    const presence = presenceForName(options.displayName);
    provider.awareness.setLocalStateField("user", presence);

    this.session = {
      sessionId: options.sessionId,
      serverUrl,
      documentUri: options.editor.document.uri,
      ydoc,
      provider,
      binding
    };

    provider.on("status", (event: { status: string }) => {
      if (!this.session || this.session.provider !== provider) {
        return;
      }
      if (event.status === "connected") {
        this.statusBar.setState({
          status: "connected",
          sessionId: options.sessionId,
          message: `Connected to ${serverUrl} as ${options.displayName}`
        });
      } else if (event.status === "disconnected") {
        this.statusBar.setState({
          status: "connecting",
          sessionId: options.sessionId,
          message: "Disconnected — retrying"
        });
      }
    });

    try {
      await waitForProviderSync(provider, 10_000);
      if (options.seedIfEmpty) {
        await binding.afterInitialSync();
      }
      this.statusBar.setState({
        status: "connected",
        sessionId: options.sessionId,
        message: `Connected to ${serverUrl} as ${options.displayName}`
      });
    } catch (error) {
      binding.dispose();
      provider.destroy();
      ydoc.destroy();
      this.session = undefined;
      this.statusBar.setState({
        status: "error",
        sessionId: options.sessionId,
        message: errorMessage(error)
      });
      await vscode.window.showErrorMessage(
        `CodeSync could not sync with ${serverUrl}. Is the server running? ${errorMessage(error)}`
      );
    }
  }
}

function waitForProviderSync(
  provider: WebsocketProvider,
  timeoutMs: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (provider.synced) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for Yjs sync after ${timeoutMs}ms`));
    }, timeoutMs);

    const onSync = (synced: boolean) => {
      if (!synced) {
        return;
      }
      cleanup();
      resolve();
    };

    const cleanup = () => {
      clearTimeout(timer);
      provider.off("sync", onSync);
    };

    provider.on("sync", onSync);
    if (provider.synced) {
      cleanup();
      resolve();
    }
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
