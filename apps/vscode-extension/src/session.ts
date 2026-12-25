import {
  FILE_SESSION_LOCK_ID,
  SESSION_KIND_PROJECT,
  findEntryById,
  findEntryByPath,
  generateSessionId,
  getFileText,
  isValidSessionId,
  normalizeSessionId,
  roomNameForSession,
  sessionKind,
  YTEXT_FIELD
} from "@codesync/shared";
import * as vscode from "vscode";
import WebSocket from "ws";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import { CollaboratorsView } from "./collaboratorsView.js";
import { LocksView } from "./locksView.js";
import { ProtectionController } from "./protection.js";
import {
  getConfiguredDisplayName,
  getExcludePatterns,
  getServerUrl,
  resolveDisplayName
} from "./config.js";
import { DocumentBinding } from "./documentBinding.js";
import { PresenceController } from "./presence.js";
import {
  collectWorkspaceSeeds,
  formatSharePreview,
  ProjectWorkspace,
  workspaceHasUserFiles
} from "./projectWorkspace.js";
import { StatusBarController, type ConnectionStatus } from "./statusBar.js";

interface BaseSession {
  sessionId: string;
  serverUrl: string;
  displayName: string;
  ydoc: Y.Doc;
  provider: WebsocketProvider;
  presence: PresenceController;
  syncedOnce: boolean;
  connection: ConnectionStatus;
}

interface FileSession extends BaseSession {
  mode: "file";
  documentUri: vscode.Uri;
  binding: DocumentBinding;
  project?: undefined;
}

interface ProjectSession extends BaseSession {
  mode: "project";
  documentUri?: undefined;
  binding?: undefined;
  project: ProjectWorkspace;
}

type ActiveSession = FileSession | ProjectSession;

export class SessionController implements vscode.Disposable {
  private session: ActiveSession | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly protection: ProtectionController;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly statusBar: StatusBarController,
    private readonly collaboratorsView: CollaboratorsView,
    private readonly locksView: LocksView
  ) {
    this.protection = new ProtectionController(() => this.refreshPresenceUi());
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          !event.affectsConfiguration("codesync.displayName") ||
          !this.session
        ) {
          return;
        }
        const configured = getConfiguredDisplayName();
        if (configured) {
          this.session.displayName = configured;
          this.session.presence.setDisplayName(configured);
          this.refreshPresenceUi();
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (!this.session || this.session.mode !== "file") {
          return;
        }
        if (document.uri.toString() !== this.session.documentUri.toString()) {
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
    await this.connectFile({
      sessionId,
      editor,
      displayName,
      seedIfEmpty: true
    });

    await this.announceSession(sessionId, "file");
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

    const sessionId = await this.promptSessionId();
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

    await this.connectFile({
      sessionId,
      editor,
      displayName,
      seedIfEmpty: true
    });
  }

  async startProject(): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) {
      await vscode.window.showErrorMessage(
        "Open a project folder before starting CodeSync project collaboration."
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

    const exclusions = getExcludePatterns();
    const seeds = await collectWorkspaceSeeds(root, exclusions);
    const preview = formatSharePreview(seeds);
    const proceed = await vscode.window.showWarningMessage(
      `Share this workspace as a CodeSync project? Collaborators will receive the folder tree and text files below. Secrets, .git, node_modules, binaries, and files over 512 KB are excluded.\n\n${preview}`,
      { modal: true },
      "Start project session"
    );
    if (proceed !== "Start project session") {
      return;
    }

    const sessionId = generateSessionId();
    await this.connectProject({
      sessionId,
      root,
      displayName,
      seed: true
    });
    await this.announceSession(sessionId, "project");
  }

  async joinProject(): Promise<void> {
    if (!(await this.confirmLeaveExisting())) {
      return;
    }

    const sessionId = await this.promptSessionId("Enter the CodeSync project session ID");
    if (!sessionId) {
      return;
    }

    const displayName = await resolveDisplayName(this.context);
    if (!displayName) {
      return;
    }

    const root = await this.pickProjectDestination();
    if (!root) {
      return;
    }

    if (await workspaceHasUserFiles(root)) {
      const proceed = await vscode.window.showWarningMessage(
        "This folder already contains files. Matching shared paths will be replaced with the current project snapshot. Unrelated local files will not be deleted. Continue?",
        { modal: true },
        "Join and replace matching files"
      );
      if (proceed !== "Join and replace matching files") {
        return;
      }
    }

    await this.connectProject({
      sessionId,
      root,
      displayName,
      seed: false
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

  async copyProjectSessionId(): Promise<void> {
    if (!this.session || this.session.mode !== "project") {
      await vscode.window.showInformationMessage(
        "No active CodeSync project session. Start or join project collaboration first."
      );
      return;
    }
    await this.copySessionId();
  }

  async leaveProject(): Promise<void> {
    if (!this.session || this.session.mode !== "project") {
      await vscode.window.showInformationMessage(
        "No active CodeSync project session."
      );
      return;
    }
    await this.leave();
  }

  async leave(reason?: string): Promise<void> {
    const current = this.session;
    this.session = undefined;
    if (!current) {
      this.collaboratorsView.reset();
      this.locksView.reset();
      this.statusBar.reset("Session ended");
      return;
    }

    current.presence.dispose();
    current.project?.dispose();
    current.binding?.dispose();
    this.protection.detach();
    current.provider.destroy();
    current.ydoc.destroy();
    this.collaboratorsView.reset();
    this.locksView.reset();
    this.statusBar.reset("Session ended");
    if (!reason) {
      await vscode.window.showInformationMessage(
        `Left CodeSync session ${current.sessionId}.`
      );
    }
  }

  dispose(): void {
    void this.leave();
    this.protection.dispose();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  async enableProtectedEditing(): Promise<void> {
    await this.protection.enable();
  }

  async disableProtectedEditing(): Promise<void> {
    await this.protection.disable();
  }

  async lockCurrentFile(): Promise<void> {
    const ctx = this.currentFileContext();
    await this.protection.lockCurrentFile(ctx?.fileId);
  }

  async lockSelectedLines(): Promise<void> {
    const ctx = this.currentFileContext();
    await this.protection.lockSelection(
      ctx?.fileId,
      ctx?.document,
      ctx?.selection,
      ctx?.ytext
    );
  }

  async unlockMyFile(): Promise<void> {
    const ctx = this.currentFileContext();
    await this.protection.unlockMyFile(ctx?.fileId);
  }

  async unlockMySelection(): Promise<void> {
    const ctx = this.currentFileContext();
    await this.protection.unlockMySelection(
      ctx?.fileId,
      ctx?.document,
      ctx?.selection
    );
  }

  async showActiveLocks(): Promise<void> {
    await this.protection.showActiveLocks();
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

  private async promptSessionId(
    prompt = "Enter the CodeSync session ID"
  ): Promise<string | undefined> {
    const sessionId = await vscode.window.showInputBox({
      prompt,
      ignoreFocusOut: true,
      validateInput: (value) =>
        isValidSessionId(value) ? undefined : "Use 3–64 letters, numbers, _ or -"
    });
    return sessionId ? normalizeSessionId(sessionId) : undefined;
  }

  private async pickProjectDestination(): Promise<vscode.Uri | undefined> {
    const current = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (current) {
      const choice = await vscode.window.showInformationMessage(
        `Join the shared project into ${current.fsPath}?`,
        { modal: true },
        "Use this folder",
        "Choose another folder"
      );
      if (choice === "Use this folder") {
        return current;
      }
      if (choice !== "Choose another folder") {
        return undefined;
      }
    }

    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Join project here",
      defaultUri: current
    });
    return picked?.[0];
  }

  private async announceSession(
    sessionId: string,
    kind: "file" | "project"
  ): Promise<void> {
    await vscode.env.clipboard.writeText(sessionId);
    const copyAgain =
      kind === "project" ? "Copy Project Session ID" : "Copy Session ID";
    const label =
      kind === "project"
        ? `CodeSync project session ${sessionId} started. The ID is on your clipboard — share it with collaborators.`
        : `CodeSync session ${sessionId} started. The ID is on your clipboard — share it with collaborators.`;
    const choice = await vscode.window.showInformationMessage(label, copyAgain);
    if (choice === copyAgain) {
      await vscode.env.clipboard.writeText(sessionId);
    }
  }

  private async connectFile(options: {
    sessionId: string;
    editor: vscode.TextEditor;
    displayName: string;
    seedIfEmpty: boolean;
  }): Promise<void> {
    const serverUrl = getServerUrl();
    const roomName = roomNameForSession(options.sessionId);
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText(YTEXT_FIELD);
    const binding = new DocumentBinding(options.editor.document.uri, ydoc, ytext, {
      fileId: FILE_SESSION_LOCK_ID,
      guard: this.protection
    });

    this.statusBar.setState({
      status: "connecting",
      sessionId: options.sessionId,
      message: `Connecting to ${serverUrl}`
    });

    const provider = this.createProvider(serverUrl, roomName, ydoc);
    this.attachProtection(provider, ydoc);
    const presence = new PresenceController(
      options.editor.document.uri,
      ydoc,
      ytext,
      provider.awareness,
      options.displayName,
      () => this.refreshPresenceUi()
    );

    const session: FileSession = {
      mode: "file",
      sessionId: options.sessionId,
      serverUrl,
      displayName: options.displayName,
      documentUri: options.editor.document.uri,
      ydoc,
      provider,
      binding,
      presence,
      syncedOnce: false,
      connection: "connecting"
    };
    this.session = session;
    this.refreshPresenceUi();
    this.bindProviderStatus(session, serverUrl);

    try {
      await waitForProviderSync(provider, 10_000);
      if (sessionKind(ydoc) === SESSION_KIND_PROJECT) {
        throw new Error(
          "That ID is a project session. Use CodeSync: Join Project Collaboration instead."
        );
      }
      if (options.seedIfEmpty) {
        await binding.afterInitialSync();
      }
      if (!this.session || this.session.provider !== provider) {
        return;
      }
      this.markConnected(session, serverUrl);
    } catch (error) {
      this.failConnect(session, options.sessionId, serverUrl, error);
    }
  }

  private async connectProject(options: {
    sessionId: string;
    root: vscode.Uri;
    displayName: string;
    seed: boolean;
  }): Promise<void> {
    const serverUrl = getServerUrl();
    const roomName = roomNameForSession(options.sessionId);
    const ydoc = new Y.Doc();

    this.statusBar.setState({
      status: "connecting",
      sessionId: options.sessionId,
      message: `Connecting to ${serverUrl}`
    });

    const provider = this.createProvider(serverUrl, roomName, ydoc);
    this.attachProtection(provider, ydoc);
    const presence = new PresenceController(
      undefined,
      ydoc,
      undefined,
      provider.awareness,
      options.displayName,
      () => this.refreshPresenceUi()
    );
    const project = new ProjectWorkspace(
      options.root,
      ydoc,
      presence,
      getExcludePatterns(),
      options.seed ? "host" : "joiner",
      this.protection,
      this.protection
    );

    const session: ProjectSession = {
      mode: "project",
      sessionId: options.sessionId,
      serverUrl,
      displayName: options.displayName,
      ydoc,
      provider,
      presence,
      project,
      syncedOnce: false,
      connection: "connecting"
    };
    this.session = session;
    this.refreshPresenceUi();
    this.bindProviderStatus(session, serverUrl);

    try {
      await waitForProviderSync(provider, 15_000);
      if (!options.seed && sessionKind(ydoc) !== SESSION_KIND_PROJECT) {
        throw new Error(
          "That ID is a single-file session. Use CodeSync: Join Collaboration Session with the file open."
        );
      }
      if (options.seed) {
        await project.seedFromDisk();
      } else {
        await project.materializeFromShared();
      }
      if (!this.session || this.session.provider !== provider) {
        return;
      }
      this.markConnected(session, serverUrl);
    } catch (error) {
      this.failConnect(session, options.sessionId, serverUrl, error);
    }
  }

  private createProvider(
    serverUrl: string,
    roomName: string,
    ydoc: Y.Doc
  ): WebsocketProvider {
    return new WebsocketProvider(serverUrl, roomName, ydoc, {
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      disableBc: true
    });
  }

  private bindProviderStatus(session: ActiveSession, serverUrl: string): void {
    session.provider.on("status", (event: { status: string }) => {
      if (!this.session || this.session.provider !== session.provider) {
        return;
      }
      if (event.status === "connected") {
        this.session.connection = "connected";
        this.session.presence.setConnection("connected");
        this.statusBar.setState({
          status: "connected",
          sessionId: session.sessionId,
          message: `Connected to ${serverUrl} as ${this.session.displayName}`
        });
        this.refreshPresenceUi();
      } else if (event.status === "disconnected") {
        const reconnecting = this.session.syncedOnce;
        this.session.connection = reconnecting ? "reconnecting" : "connecting";
        this.session.presence.setConnection("reconnecting");
        this.statusBar.setState({
          status: this.session.connection,
          sessionId: session.sessionId,
          message: reconnecting
            ? "Reconnecting — waiting for the server"
            : "Disconnected — retrying"
        });
        this.refreshPresenceUi();
      }
    });
  }

  private markConnected(session: ActiveSession, serverUrl: string): void {
    session.syncedOnce = true;
    session.connection = "connected";
    session.presence.setConnection("connected");
    this.statusBar.setState({
      status: "connected",
      sessionId: session.sessionId,
      message: `Connected to ${serverUrl} as ${session.displayName}`
    });
    this.refreshPresenceUi();
  }

  private failConnect(
    session: ActiveSession,
    sessionId: string,
    serverUrl: string,
    error: unknown
  ): void {
    if (this.session?.provider === session.provider) {
      this.session = undefined;
    }
    session.presence.dispose();
    session.project?.dispose();
    session.binding?.dispose();
    this.protection.detach();
    session.provider.destroy();
    session.ydoc.destroy();
    this.collaboratorsView.reset();
    this.locksView.reset();
    this.statusBar.setState({
      status: "error",
      sessionId,
      message: errorMessage(error)
    });
    void vscode.window.showErrorMessage(
      `CodeSync could not sync with ${serverUrl}. Is the server running? ${errorMessage(error)}`
    );
  }

  private refreshPresenceUi(): void {
    const current = this.session;
    if (!current) {
      this.collaboratorsView.reset();
      this.locksView.reset();
      return;
    }
    const remotes = current.presence.remoteCollaborators();
    const local = current.presence.localIdentity();
    const status = this.connectionStatus();
    const protection = this.protection.state;
    this.statusBar.setState({
      collaboratorCount: status === "connected" ? 1 + remotes.length : 0,
      protectionEnabled: protection.protectionEnabled,
      lockCount: protection.locks.length,
      message:
        status === "connected"
          ? `Connected as ${local.name}${
              remotes.length > 0
                ? ` · ${remotes.map((item) => item.user.name).join(", ")}`
                : ""
            }`
          : undefined
    });
    this.collaboratorsView.setSnapshot({
      sessionId: current.sessionId,
      status,
      localName: local.name,
      localColor: local.color,
      remotes
    });
    this.locksView.setSnapshot(
      protection,
      current.sessionId,
      (fileId) => this.lockPathLabel(fileId)
    );
  }

  private attachProtection(provider: WebsocketProvider, ydoc: Y.Doc): void {
    this.protection.attach(provider, ydoc);
    this.protection.fileIdForEditor = (editor) =>
      this.fileIdForDocument(editor.document);
  }

  private currentFileContext():
    | {
        fileId: string;
        document: vscode.TextDocument;
        selection: vscode.Selection;
        ytext: Y.Text;
      }
    | undefined {
    const current = this.session;
    const editor = vscode.window.activeTextEditor;
    if (!current || !editor) {
      return undefined;
    }
    const fileId = this.fileIdForDocument(editor.document);
    if (!fileId) {
      return undefined;
    }
    const ytext =
      current.mode === "file"
        ? current.ydoc.getText(YTEXT_FIELD)
        : getFileText(current.ydoc, fileId);
    if (!ytext) {
      return undefined;
    }
    return {
      fileId,
      document: editor.document,
      selection: editor.selection,
      ytext
    };
  }

  private fileIdForDocument(document: vscode.TextDocument): string | undefined {
    const current = this.session;
    if (!current) {
      return undefined;
    }
    if (current.mode === "file") {
      return document.uri.toString() === current.documentUri.toString()
        ? FILE_SESSION_LOCK_ID
        : undefined;
    }
    const relative = current.project.relativePath(document.uri);
    return relative ? findEntryByPath(current.ydoc, relative)?.id : undefined;
  }

  private lockPathLabel(fileId: string): string {
    const current = this.session;
    if (!current || fileId === FILE_SESSION_LOCK_ID) {
      return current?.mode === "file" ? "shared file" : fileId;
    }
    return findEntryById(current.ydoc, fileId)?.path ?? fileId;
  }

  private connectionStatus(): ConnectionStatus {
    if (!this.session) {
      return "disconnected";
    }
    return this.session.connection;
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
