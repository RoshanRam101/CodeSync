import {
  ACCESS_REVOKED_MESSAGE,
  ACCESS_REVOKED_RELOAD_PROMPT,
  BLOCKED_SESSIONS_KEY,
  CODESYNC_URI_SCHEME,
  FILE_SESSION_LOCK_ID,
  REVOKE_RELOAD_KEY,
  SESSION_KIND_PROJECT,
  VIRTUAL_RESUME_KEY,
  classifyAccessFailure,
  decodeVirtualAuthority,
  type AccessFailure,
  isSessionBlocked,
  parseBlockedSessions,
  parseRevokeReloadState,
  planRevokeWorkspaceCleanup,
  planVirtualDocumentCleanup,
  shouldExecuteRevokeReload,
  shouldRestoreProject,
  withSessionBlocked,
  applySyncPlanToDisk,
  buildSyncPlan,
  checkoutEntries,
  collectLocalTextMap,
  compareProjectTrees,
  destinationIsEmpty,
  findEntryById,
  findEntryByPath,
  findResumeWorkspaceFolder,
  findVirtualFolderAuthority,
  formatProjectStats,
  generateSessionId,
  getFileText,
  isValidInvitationToken,
  isValidSessionId,
  normalizeSessionId,
  parseProjectResume,
  projectStats,
  projectWithinTransferLimits,
  roomNameForSession,
  sessionKind,
  writeSnapshotToDisk,
  YTEXT_FIELD,
  type ProjectResumeState
} from "@codesync/shared";
import * as vscode from "vscode";
import WebSocket from "ws";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import {
  AccessController,
  type AccessRosterEntry
} from "./accessController.js";
import { CollaboratorsView } from "./collaboratorsView.js";
import {
  IDENTITY_WARNING,
  loadOrCreateDeviceIdentity,
  clearStoredInvitation,
  loadStoredInvitation,
  storeInvitation
} from "./identity.js";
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
  ProjectWorkspace
} from "./projectWorkspace.js";
import { StatusBarController, type ConnectionStatus } from "./statusBar.js";
import {
  confirmTransfer,
  pickEmptyDestination,
  pickJoinMode,
  reviewSyncFolder
} from "./joinUi.js";
import type { CodeSyncFileSystem } from "./virtualFs.js";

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
  project?: ProjectWorkspace;
  backing: "disk" | "virtual";
  virtualFolder?: vscode.Uri;
  checkoutFolder?: vscode.Uri;
  unsyncedPaths?: ReadonlySet<string>;
}

type ActiveSession = FileSession | ProjectSession;

export class SessionController implements vscode.Disposable {
  private session: ActiveSession | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly protection: ProtectionController;
  private access: AccessController | undefined;
  private accessListener: { dispose: () => void } | undefined;
  private readonly promptedRequests = new Set<string>();
  private fileSystem: CodeSyncFileSystem | undefined;
  private shuttingDown: Promise<void> | undefined;
  private endingSession = false;

  setFileSystem(fileSystem: CodeSyncFileSystem): void {
    this.fileSystem = fileSystem;
  }

  /**
   * After a multi-root reload, the in-memory session is gone. Virtual
   * codesync:// folders and local checkout/sync-folder roots are restored
   * from persisted non-secret metadata. Checkout restore does not
   * re-download over existing files.
   */
  async restoreProjectIfNeeded(): Promise<void> {
    if (this.session) {
      return;
    }
    const folders = (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
      scheme: folder.uri.scheme,
      authority: folder.uri.authority,
      uri: folder.uri.toString()
    }));
    const resume = parseProjectResume(
      this.context.globalState.get(VIRTUAL_RESUME_KEY)
    );
    const blocked = parseBlockedSessions(
      this.context.globalState.get(BLOCKED_SESSIONS_KEY)
    );
    const pendingReload = parseRevokeReloadState(
      this.context.globalState.get(REVOKE_RELOAD_KEY)
    );
    if (pendingReload) {
      await this.context.globalState.update(REVOKE_RELOAD_KEY, undefined);
    }
    const virtualId = findVirtualFolderAuthority(folders);
    const revokedIds = new Set(Object.keys(blocked));
    if (pendingReload) {
      revokedIds.add(pendingReload.sessionId);
    }
    const revokeReason = pendingReload?.message ?? ACCESS_REVOKED_MESSAGE;
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme !== CODESYNC_URI_SCHEME) {
        continue;
      }
      const tabId = decodeVirtualAuthority(document.uri.authority);
      if (tabId && revokedIds.has(tabId)) {
        this.fileSystem?.tombstone(tabId, revokeReason);
      }
    }
    const staleVirtualId =
      (virtualId && revokedIds.has(virtualId) ? virtualId : undefined) ??
      pendingReload?.sessionId;
    if (staleVirtualId) {
      this.fileSystem?.tombstone(staleVirtualId, revokeReason);
      this.removeWorkspaceFolder(this.fileSystem?.rootUri(staleVirtualId));
    }
    if (pendingReload) {
      this.statusBar.reset(pendingReload.message);
      void vscode.window.showWarningMessage(pendingReload.message);
    }
    if (resume && revokedIds.has(resume.sessionId)) {
      await this.clearProjectResume();
      if (!pendingReload) {
        this.statusBar.reset("Access revoked");
      }
      return;
    }
    const liveVirtualId =
      virtualId && !revokedIds.has(virtualId) ? virtualId : undefined;
    if (!shouldRestoreProject(resume, blocked) && !liveVirtualId) {
      return;
    }

    if (!resume) {
      if (!liveVirtualId) {
        return;
      }
      this.fileSystem?.markPending(liveVirtualId);
      this.statusBar.setState({
        status: "error",
        sessionId: liveVirtualId,
        message:
          "Virtual folder is disconnected. Join the project session again. Local files were not modified."
      });
      void vscode.window.showWarningMessage(
        `CodeSync found a virtual folder for ${liveVirtualId} but has no reconnect metadata. Use Join Project Collaboration with that session ID. Your other local folders were not modified.`
      );
      return;
    }

    const matched = findResumeWorkspaceFolder(folders, resume);
    if (!matched) {
      console.info(
        `[codesync] resume ${resume.joinMode} ${resume.sessionId} has no matching workspace folder`
      );
      this.statusBar.setState({
        status: "error",
        sessionId: resume.sessionId,
        message:
          "CodeSync session metadata is present but the checkout folder is not in this workspace. Join again."
      });
      void vscode.window.showWarningMessage(
        `CodeSync could not restore session ${resume.sessionId}. The recorded folder is not open in this workspace. Use Join Project Collaboration. Other local folders were not modified.`
      );
      return;
    }

    console.info(
      `[codesync] restoring ${resume.joinMode} session ${resume.sessionId} at ${matched.uri}`
    );
    this.statusBar.setState({
      status: "connecting",
      sessionId: resume.sessionId,
      message: `Reconnecting ${resume.joinMode} session ${resume.sessionId}`
    });

    if (resume.joinMode === "virtual") {
      this.fileSystem?.markPending(resume.sessionId);
      await this.connectProject({
        sessionId: resume.sessionId,
        displayName: resume.displayName,
        seed: false,
        backing: "virtual",
        serverUrl: resume.serverUrl,
        invitation:
          (await loadStoredInvitation(
            this.context.secrets,
            resume.sessionId
          )) ?? "",
        asHost: false
      });
      const current = this.session;
      if (!current || current.mode !== "project") {
        return;
      }
      await this.attachVirtualWorkspace(current, { restored: true });
      return;
    }

    const root = vscode.workspace.workspaceFolders?.find(
      (folder) => folder.uri.toString() === matched.uri
    );
    if (!root) {
      return;
    }
    await this.connectProject({
      sessionId: resume.sessionId,
      displayName: resume.displayName,
      seed: false,
      backing: "disk",
      serverUrl: resume.serverUrl,
      invitation:
        (await loadStoredInvitation(this.context.secrets, resume.sessionId)) ??
        "",
      asHost: false
    });
    const current = this.session;
    if (!current || current.mode !== "project") {
      return;
    }
    await this.attachRestoredDisk(current, root.uri, resume);
  }

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly statusBar: StatusBarController,
    private readonly collaboratorsView: CollaboratorsView,
    private readonly locksView: LocksView
  ) {
    this.protection = new ProtectionController(() => this.refreshPresenceUi());
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders((event) => {
        this.onWorkspaceFoldersChanged(event);
      }),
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
      seedIfEmpty: true,
      invitation: "",
      asHost: true
    });
    if (!this.session) {
      return;
    }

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

    const invitation = await this.promptInvitation(sessionId);
    if (!invitation) {
      return;
    }

    const proceed = await vscode.window.showWarningMessage(
      "Joining will replace this editor with the shared document if the session already has content. The host must approve this device before any project data is sent. Continue?",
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
      seedIfEmpty: true,
      invitation,
      asHost: false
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
      `Share this local folder as a CodeSync project? Your files stay here and will live-synchronize with collaborators. Secrets, .git, node_modules, binaries, and files over 512 KB are excluded.\n\n${preview}`,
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
      seed: true,
      backing: "disk",
      invitation: "",
      asHost: true
    });
    if (!this.session) {
      return;
    }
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

    const invitation = await this.promptInvitation(sessionId);
    if (!invitation) {
      return;
    }

    await this.connectProject({
      sessionId,
      displayName,
      seed: false,
      backing: "virtual",
      invitation,
      asHost: false
    });
    const current = this.session;
    if (!current || current.mode !== "project") {
      return;
    }

    const stats = projectStats(current.ydoc);
    const mode = await pickJoinMode(sessionId, stats);
    if (!mode) {
      await this.leave("Join cancelled");
      await vscode.window.showInformationMessage(
        "Join cancelled. Local project files were not modified."
      );
      return;
    }

    if (mode === "virtual") {
      await this.attachVirtualWorkspace(current);
      return;
    }
    if (mode === "checkout") {
      await this.attachLocalCheckout(current, stats);
      return;
    }
    await this.attachExistingFolderSync(current, stats);
  }

  async exportProject(): Promise<void> {
    const current = this.session;
    if (!current || current.mode !== "project") {
      await vscode.window.showInformationMessage(
        "Start or join a CodeSync project session before exporting."
      );
      return;
    }
    const stats = projectStats(current.ydoc);
    const limits = projectWithinTransferLimits(stats);
    if (!limits.ok) {
      await vscode.window.showErrorMessage(limits.reason ?? "Project is too large to export.");
      return;
    }
    const dest = await pickEmptyDestination("Export shared project here");
    if (!dest) {
      return;
    }
    const empty = await destinationIsEmpty(dest.fsPath);
    if (!empty.ok) {
      await vscode.window.showErrorMessage(
        empty.reason ?? "Choose an empty folder for the export."
      );
      return;
    }
    if (!(await confirmTransfer(`Export a snapshot to ${dest.fsPath}?`, stats))) {
      return;
    }
    const result = await writeSnapshotToDisk(dest.fsPath, checkoutEntries(current.ydoc));
    if (!result.ok) {
      await vscode.window.showErrorMessage(
        `Export failed. ${result.reason ?? ""} The destination was left empty.`
      );
      return;
    }
    await vscode.window.showInformationMessage(
      `Exported ${formatProjectStats(stats)} to ${dest.fsPath}. This folder is not live-synchronized. Use Create Local Copy to collaborate from a checkout.`
    );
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

  async copyInvitation(): Promise<void> {
    const token = this.access?.state.invitation;
    if (!this.session || !this.access?.isHost || !token) {
      await vscode.window.showInformationMessage(
        "Only the session host can copy the invitation after the server admits this device."
      );
      return;
    }
    await vscode.env.clipboard.writeText(token);
    await vscode.window.showInformationMessage(
      `Copied invitation. Share it with people you want to admit. ${IDENTITY_WARNING}`
    );
  }

  async rotateInvitation(): Promise<void> {
    if (!this.session || !this.access?.isHost) {
      await vscode.window.showInformationMessage(
        "Only the session host can rotate the invitation."
      );
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      "Rotate the invitation? The old token will stop working. Pending joiners are disconnected. Already approved devices stay approved but need the new invitation to reconnect.",
      { modal: true },
      "Rotate"
    );
    if (confirm !== "Rotate") {
      return;
    }
    this.access.rotateInvitation();
    await vscode.window.showInformationMessage(
      "Invitation rotated. Copy the new invitation to share it."
    );
  }

  async showFingerprint(): Promise<void> {
    const fingerprint =
      this.access?.state.fingerprint ??
      (await loadOrCreateDeviceIdentity(this.context.secrets)).fingerprint;
    await vscode.window.showInformationMessage(
      `This device fingerprint: ${fingerprint}\n\n${IDENTITY_WARNING}`
    );
  }

  async approveParticipant(participantId?: string): Promise<void> {
    await this.hostDecide("approve", participantId);
  }

  async denyParticipant(participantId?: string): Promise<void> {
    await this.hostDecide("deny", participantId);
  }

  async revokeParticipant(participantId?: string): Promise<void> {
    if (!this.access?.isHost) {
      await vscode.window.showInformationMessage(
        "Only the session host can revoke a participant."
      );
      return;
    }
    const approved = this.access.state.roster.filter(
      (item) => item.status === "approved" && item.role !== "host"
    );
    const target =
      participantId ??
      (
        await vscode.window.showQuickPick(
          approved.map((item) => ({
            label: item.displayName,
            description: item.fingerprint,
            id: item.participantId
          })),
          { placeHolder: "Revoke which approved participant?" }
        )
      )?.id;
    if (!target) {
      return;
    }
    this.access.revoke(target);
  }

  async leaveProject(): Promise<void> {
    if (!this.session || this.session.mode !== "project") {
      await this.clearProjectResume();
      await vscode.window.showInformationMessage(
        "No active CodeSync project session."
      );
      return;
    }
    await this.leave();
  }

  async leave(reason?: string): Promise<void> {
    await this.teardownSession({
      removeVirtualFolder: true,
      clearResume: true,
      announce: !reason,
      reason
    });
  }

  dispose(): void {
    void this.shutdown();
  }

  shutdown(): Promise<void> {
    if (this.shuttingDown) {
      return this.shuttingDown;
    }
    this.shuttingDown = this.teardownSession({
      removeVirtualFolder: false,
      clearResume: false,
      announce: false,
      reason: "Extension host shutting down"
    }).finally(() => {
      this.protection.dispose();
      for (const disposable of this.disposables) {
        disposable.dispose();
      }
    });
    return this.shuttingDown;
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

  private async hostDecide(
    action: "approve" | "deny",
    participantId?: string
  ): Promise<void> {
    if (!this.access?.isHost) {
      await vscode.window.showInformationMessage(
        "Only the session host can approve or deny join requests."
      );
      return;
    }
    const pending = this.access.state.pending;
    const target =
      participantId ??
      (
        await vscode.window.showQuickPick(
          pending.map((item) => ({
            label: item.displayName,
            description: item.fingerprint,
            id: item.participantId
          })),
          {
            placeHolder:
              action === "approve"
                ? "Approve which pending participant?"
                : "Deny which pending participant?"
          }
        )
      )?.id;
    if (!target) {
      return;
    }
    if (action === "approve") {
      this.access.approve(target);
      return;
    }
    this.access.deny(target);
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

  private async promptInvitation(sessionId: string): Promise<string | undefined> {
    const remembered = await loadStoredInvitation(this.context.secrets, sessionId);
    const token = await vscode.window.showInputBox({
      prompt:
        "Enter the host's invitation token (inv-…). This proves you were invited, not who you are.",
      placeHolder: "inv-…",
      value: remembered,
      ignoreFocusOut: true,
      validateInput: (value) =>
        isValidInvitationToken(value.trim())
          ? undefined
          : "Invitation tokens look like inv- followed by 64 hex characters"
    });
    if (!token) {
      return undefined;
    }
    const trimmed = token.trim();
    await storeInvitation(this.context.secrets, sessionId, trimmed);
    return trimmed;
  }

  private async attachVirtualWorkspace(
    session: ProjectSession,
    options?: { restored?: boolean }
  ): Promise<void> {
    const fs = this.fileSystem;
    if (!fs) {
      await this.leave("Virtual filesystem unavailable");
      await vscode.window.showErrorMessage(
        "CodeSync could not open a virtual workspace because the filesystem provider is missing."
      );
      return;
    }
    const rootPreview = fs.rootUri(session.sessionId);
    await this.persistProjectResume({
      sessionId: session.sessionId,
      serverUrl: session.serverUrl,
      displayName: session.displayName,
      joinMode: "virtual",
      rootUri: rootPreview?.toString() ?? `${CODESYNC_URI_SCHEME}://${session.sessionId}/`
    });
    fs.markPending(session.sessionId);
    fs.bind({
      sessionId: session.sessionId,
      ydoc: session.ydoc,
      fsAuthority: this.protection
    });
    const root = fs.rootUri(session.sessionId);
    if (!root) {
      await this.leave("Virtual root missing");
      return;
    }
    if (!options?.restored) {
      this.addWorkspaceFolder(root, `CodeSync ${session.sessionId.slice(0, 14)}`);
    }
    session.backing = "virtual";
    session.virtualFolder = root;
    const project = new ProjectWorkspace(
      root,
      session.ydoc,
      session.presence,
      getExcludePatterns(),
      "joiner",
      this.protection,
      this.protection,
      "virtual"
    );
    session.project = project;
    await project.materializeFromShared();
    this.markConnected(session, session.serverUrl);
    if (options?.restored) {
      vscode.window.setStatusBarMessage(
        `CodeSync: Restored virtual workspace ${session.sessionId}`,
        4_000
      );
      return;
    }
    await vscode.window.showInformationMessage(
      `Opened a virtual CodeSync workspace for ${session.sessionId}. Your other local folders were not modified.`
    );
  }

  private async attachLocalCheckout(
    session: ProjectSession,
    stats: ReturnType<typeof projectStats>
  ): Promise<void> {
    const limits = projectWithinTransferLimits(stats);
    if (!limits.ok) {
      await vscode.window.showErrorMessage(limits.reason ?? "Project is too large.");
      await this.leave("Checkout refused");
      return;
    }
    const dest = await pickEmptyDestination("Create local copy here");
    if (!dest) {
      await this.leave("Checkout cancelled");
      return;
    }
    const empty = await destinationIsEmpty(dest.fsPath);
    if (!empty.ok) {
      await vscode.window.showErrorMessage(
        empty.reason ?? "Choose an empty folder for the local copy."
      );
      await this.leave("Checkout refused");
      return;
    }
    if (
      !(await confirmTransfer(
        `Download ${formatProjectStats(stats)} into ${dest.fsPath} and live-sync that copy? Your other folders stay untouched.`,
        stats
      ))
    ) {
      await this.leave("Checkout cancelled");
      return;
    }
    const result = await writeSnapshotToDisk(dest.fsPath, checkoutEntries(session.ydoc));
    if (!result.ok) {
      await vscode.window.showErrorMessage(
        `Local copy failed. ${result.reason ?? ""} Partial files were removed.`
      );
      await this.leave("Checkout failed");
      return;
    }
    session.backing = "disk";
    session.checkoutFolder = dest;
    await this.persistProjectResume({
      sessionId: session.sessionId,
      serverUrl: session.serverUrl,
      displayName: session.displayName,
      joinMode: "checkout",
      rootUri: dest.toString()
    });
    this.addWorkspaceFolder(dest, `CodeSync copy`);
    if (!this.session || this.session.provider !== session.provider) {
      return;
    }
    const project = new ProjectWorkspace(
      dest,
      session.ydoc,
      session.presence,
      getExcludePatterns(),
      "joiner",
      this.protection,
      this.protection,
      "disk"
    );
    session.project = project;
    await project.materializeFromShared();
    this.markConnected(session, session.serverUrl);
    await vscode.window.showInformationMessage(
      `Live-syncing ${dest.fsPath}. Collaborator edits will change this copy.`
    );
  }

  private async attachExistingFolderSync(
    session: ProjectSession,
    stats: ReturnType<typeof projectStats>
  ): Promise<void> {
    const dest = await pickEmptyDestination("Compare this folder");
    if (!dest) {
      await this.leave("Sync cancelled");
      return;
    }
    const local = await collectLocalTextMap(dest.fsPath, getExcludePatterns());
    const snapshot = checkoutEntries(session.ydoc);
    const diff = compareProjectTrees(
      new Map(
        snapshot
          .filter((entry) => entry.kind === "file")
          .map((entry) => [entry.path, entry.content ?? ""])
      ),
      local
    );
    const choices = await reviewSyncFolder(dest, diff, snapshot);
    if (!choices) {
      await this.leave("Sync cancelled");
      await vscode.window.showInformationMessage(
        "Existing-folder sync cancelled. Local files were not modified."
      );
      return;
    }
    const plan = buildSyncPlan(diff, snapshot, choices, true);
    const result = await applySyncPlanToDisk(dest.fsPath, plan);
    if (!result.ok) {
      await vscode.window.showErrorMessage(
        `Folder sync failed. ${result.reason ?? ""} Check ${dest.fsPath}.`
      );
      await this.leave("Sync failed");
      return;
    }
    const unsynced = new Set(plan.skip);
    session.backing = "disk";
    session.unsyncedPaths = unsynced;
    session.checkoutFolder = dest;
    await this.persistProjectResume({
      sessionId: session.sessionId,
      serverUrl: session.serverUrl,
      displayName: session.displayName,
      joinMode: "sync-folder",
      rootUri: dest.toString(),
      unsyncedPaths: [...unsynced]
    });
    this.addWorkspaceFolder(dest, dest.path.split("/").pop() || "CodeSync folder");
    if (!this.session || this.session.provider !== session.provider) {
      return;
    }
    const project = new ProjectWorkspace(
      dest,
      session.ydoc,
      session.presence,
      getExcludePatterns(),
      "joiner",
      this.protection,
      this.protection,
      "disk",
      unsynced
    );
    session.project = project;
    await project.materializeFromShared();
    this.markConnected(session, session.serverUrl);
    const skipped =
      unsynced.size > 0
        ? ` ${unsynced.size} conflicting file(s) were kept local and are not synchronized.`
        : "";
    await vscode.window.showInformationMessage(
      `Synchronized approved files in ${dest.fsPath}.${skipped}`
    );
  }

  private async attachRestoredDisk(
    session: ProjectSession,
    root: vscode.Uri,
    resume: ProjectResumeState
  ): Promise<void> {
    const unsynced = new Set(resume.unsyncedPaths ?? []);
    session.backing = "disk";
    session.checkoutFolder = root;
    session.unsyncedPaths = unsynced;
    const project = new ProjectWorkspace(
      root,
      session.ydoc,
      session.presence,
      getExcludePatterns(),
      "joiner",
      this.protection,
      this.protection,
      "disk",
      unsynced
    );
    session.project = project;
    await project.materializeFromShared({ preserveExistingDisk: true });
    this.markConnected(session, session.serverUrl);
    vscode.window.setStatusBarMessage(
      `CodeSync: Restored ${resume.joinMode} session ${session.sessionId}`,
      4_000
    );
  }

  private async teardownSession(options: {
    removeVirtualFolder: boolean;
    clearResume: boolean;
    announce: boolean;
    reason?: string;
    tombstoneReason?: string;
  }): Promise<void> {
    const current = this.session;
    this.session = undefined;
    if (!current) {
      if (options.clearResume) {
        await this.clearProjectResume();
        this.fileSystem?.clear();
      }
      this.collaboratorsView.reset();
      this.locksView.reset();
      this.statusBar.reset("Session ended");
      return;
    }
    if (current.mode === "project") {
      await current.project?.flushPending();
    } else {
      await DocumentBinding.flush();
    }
    current.presence.dispose();
    current.project?.dispose();
    current.binding?.dispose();
    this.protection.detach();
    this.detachAccess();
    if (options.tombstoneReason && current.mode === "project") {
      this.fileSystem?.tombstone(current.sessionId, options.tombstoneReason);
    } else if (options.clearResume) {
      await this.clearProjectResume();
      this.fileSystem?.clear();
    } else {
      this.fileSystem?.unbind();
      if (current.mode === "project" && current.backing === "virtual") {
        this.fileSystem?.markPending(current.sessionId);
      }
    }
    if (options.clearResume) {
      await this.clearProjectResume();
    }
    if (options.removeVirtualFolder && current.mode === "project") {
      this.removeWorkspaceFolder(current.virtualFolder);
    }
    current.provider.destroy();
    current.ydoc.destroy();
    this.collaboratorsView.reset();
    this.locksView.reset();
    this.statusBar.reset("Session ended");
    if (options.announce) {
      await vscode.window.showInformationMessage(
        `Left CodeSync session ${current.sessionId}.`
      );
    }
  }

  private async persistProjectResume(state: ProjectResumeState): Promise<void> {
    console.info(
      `[codesync] persist-resume ${state.joinMode} ${state.sessionId} ${state.rootUri}`
    );
    await this.context.globalState.update(VIRTUAL_RESUME_KEY, state);
  }

  private async clearProjectResume(): Promise<void> {
    await this.context.globalState.update(VIRTUAL_RESUME_KEY, undefined);
  }

  private onWorkspaceFoldersChanged(
    event: vscode.WorkspaceFoldersChangeEvent
  ): void {
    if (this.endingSession) {
      return;
    }
    const current = this.session;
    if (!current || current.mode !== "project") {
      return;
    }
    if (current.backing === "virtual") {
      const removed = event.removed.some(
        (folder) =>
          folder.uri.scheme === CODESYNC_URI_SCHEME &&
          folder.uri.authority === current.sessionId
      );
      if (removed) {
        void this.leave("Virtual folder removed");
      }
      return;
    }
    const checkout = current.checkoutFolder;
    if (!checkout) {
      return;
    }
    const removed = event.removed.some(
      (folder) => folder.uri.toString() === checkout.toString()
    );
    if (removed) {
      void this.leave("Checkout folder removed");
    }
  }

  private addWorkspaceFolder(uri: vscode.Uri, name: string): void {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const exists = folders.some((folder) => folder.uri.toString() === uri.toString());
    if (exists) {
      return;
    }
    console.info(
      `[codesync] add-workspace-folder ${uri.toString()} (single-folder to multi-root reloads the extension host)`
    );
    vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri, name });
  }

  private removeWorkspaceFolder(uri: vscode.Uri | undefined): void {
    if (!uri) {
      return;
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    const index = folders.findIndex((folder) => folder.uri.toString() === uri.toString());
    if (index < 0) {
      return;
    }
    vscode.workspace.updateWorkspaceFolders(index, 1);
  }

  private async announceSession(
    sessionId: string,
    kind: "file" | "project"
  ): Promise<void> {
    const invitation = this.access?.state.invitation;
    const fingerprint = this.access?.state.fingerprint;
    const share = invitation
      ? `${sessionId}\n${invitation}`
      : sessionId;
    await vscode.env.clipboard.writeText(share);
    const copyAgain =
      kind === "project" ? "Copy Project Session ID" : "Copy Session ID";
    const label =
      kind === "project"
        ? `CodeSync project session ${sessionId} started.`
        : `CodeSync session ${sessionId} started.`;
    const identity = fingerprint ? ` This device fingerprint: ${fingerprint}.` : "";
    const inviteHint = invitation
      ? " Session ID and invitation are on your clipboard — share both. The invitation is a secret; rotating it invalidates unused copies."
      : "";
    const choice = await vscode.window.showInformationMessage(
      `${label}${inviteHint}${identity} ${IDENTITY_WARNING}`,
      copyAgain,
      "Copy Invitation"
    );
    if (choice === copyAgain) {
      await vscode.env.clipboard.writeText(sessionId);
    } else if (choice === "Copy Invitation" && invitation) {
      await vscode.env.clipboard.writeText(invitation);
    }
  }

  private async connectFile(options: {
    sessionId: string;
    editor: vscode.TextEditor;
    displayName: string;
    seedIfEmpty: boolean;
    invitation: string;
    asHost: boolean;
  }): Promise<void> {
    let serverUrl: string;
    try {
      serverUrl = getServerUrl();
    } catch (error) {
      await vscode.window.showErrorMessage(
        error instanceof Error ? error.message : String(error)
      );
      return;
    }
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

    this.endingSession = false;
    const provider = this.createProvider(serverUrl, roomName, ydoc);
    await this.attachAccess(
      provider,
      options.sessionId,
      options.displayName,
      options.invitation
    );
    this.attachProtection(provider, ydoc);
    provider.connect();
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
      await this.access?.waitUntilAdmitted(options.asHost ? 20_000 : 10 * 60_000);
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
    root?: vscode.Uri;
    displayName: string;
    seed: boolean;
    backing: "disk" | "virtual";
    serverUrl?: string;
    invitation: string;
    asHost: boolean;
  }): Promise<void> {
    let serverUrl: string;
    try {
      serverUrl = options.serverUrl ?? getServerUrl();
    } catch (error) {
      await vscode.window.showErrorMessage(
        error instanceof Error ? error.message : String(error)
      );
      return;
    }
    const roomName = roomNameForSession(options.sessionId);
    const ydoc = new Y.Doc();

    this.statusBar.setState({
      status: "connecting",
      sessionId: options.sessionId,
      message: `Connecting to ${serverUrl}`
    });

    this.endingSession = false;
    const provider = this.createProvider(serverUrl, roomName, ydoc);
    await this.attachAccess(
      provider,
      options.sessionId,
      options.displayName,
      options.invitation
    );
    this.attachProtection(provider, ydoc);
    provider.connect();
    const presence = new PresenceController(
      undefined,
      ydoc,
      undefined,
      provider.awareness,
      options.displayName,
      () => this.refreshPresenceUi()
    );
    const project =
      options.seed && options.root
        ? new ProjectWorkspace(
            options.root,
            ydoc,
            presence,
            getExcludePatterns(),
            "host",
            this.protection,
            this.protection,
            options.backing
          )
        : undefined;

    const session: ProjectSession = {
      mode: "project",
      sessionId: options.sessionId,
      serverUrl,
      displayName: options.displayName,
      ydoc,
      provider,
      presence,
      project,
      backing: options.backing,
      syncedOnce: false,
      connection: "connecting"
    };
    this.session = session;
    this.refreshPresenceUi();
    this.bindProviderStatus(session, serverUrl);

    try {
      await this.access?.waitUntilAdmitted(options.asHost ? 20_000 : 10 * 60_000);
      await waitForProviderSync(provider, 15_000);
      if (!options.seed && sessionKind(ydoc) !== SESSION_KIND_PROJECT) {
        throw new Error(
          "That ID is a single-file session. Use CodeSync: Join Collaboration Session with the file open."
        );
      }
      if (options.seed && project) {
        await project.seedFromDisk();
      }
      if (!this.session || this.session.provider !== provider) {
        return;
      }
      if (options.seed) {
        this.markConnected(session, serverUrl);
      }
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
      disableBc: true,
      connect: false
    });
  }

  private bindProviderStatus(session: ActiveSession, serverUrl: string): void {
    session.provider.on("status", (event: { status: string }) => {
      if (!this.session || this.session.provider !== session.provider) {
        return;
      }
      if (event.status === "connected") {
        if (this.access && !this.access.isAdmitted) {
          this.session.connection = "connecting";
          this.session.presence.setConnection("reconnecting");
          this.statusBar.setState({
            status: "connecting",
            sessionId: session.sessionId,
            message:
              this.access.state.status === "pending"
                ? `Waiting for host approval · ${this.access.state.fingerprint}`
                : "Authenticating this device"
          });
          this.refreshPresenceUi();
          return;
        }
        this.session.connection = "connected";
        this.session.presence.setConnection("connected");
        this.statusBar.setState({
          status: "connected",
          sessionId: session.sessionId,
          message: `Connected to ${serverUrl} as ${this.session.displayName}`
        });
        this.refreshPresenceUi();
      } else if (event.status === "disconnected") {
        if (this.endingSession || this.access?.state.status === "denied") {
          return;
        }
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

  private async endSessionDueToAccess(
    failure: AccessFailure,
    session?: ActiveSession
  ): Promise<void> {
    if (this.endingSession) {
      return;
    }
    this.endingSession = true;
    const current = session ?? this.session;
    let cleanupPlan: ReturnType<typeof planVirtualDocumentCleanup> = {
      close: [],
      keepDirty: []
    };
    if (current) {
      try {
        current.provider.disconnect();
      } catch {
        // Already closing.
      }
      await clearStoredInvitation(this.context.secrets, current.sessionId);
      if (failure.kind === "revoked") {
        await this.rememberBlockedSession(current.sessionId);
      }
      if (current.mode === "project" && current.backing === "virtual") {
        cleanupPlan = await this.closeCleanVirtualEditors(current.sessionId);
      }
    }
    const hasVirtualFolder = this.hasVirtualWorkspaceFolder(current);
    await this.teardownSession({
      removeVirtualFolder: true,
      clearResume: true,
      announce: false,
      reason: failure.userMessage,
      tombstoneReason:
        current?.mode === "project" ? failure.userMessage : undefined
    });
    this.statusBar.reset(failure.userMessage);
    await this.finishAccessLossUi(failure, current, cleanupPlan, hasVirtualFolder);
  }

  private hasVirtualWorkspaceFolder(session: ActiveSession | undefined): boolean {
    if (!session || session.mode !== "project" || session.backing !== "virtual") {
      return false;
    }
    if (session.virtualFolder) {
      return true;
    }
    return (vscode.workspace.workspaceFolders ?? []).some(
      (folder) =>
        folder.uri.scheme === CODESYNC_URI_SCHEME &&
        folder.uri.authority === session.sessionId
    );
  }

  private async finishAccessLossUi(
    failure: AccessFailure,
    session: ActiveSession | undefined,
    cleanupPlan: ReturnType<typeof planVirtualDocumentCleanup>,
    hasVirtualFolder: boolean
  ): Promise<void> {
    const pendingReload = parseRevokeReloadState(
      this.context.globalState.get(REVOKE_RELOAD_KEY)
    );
    const decision = planRevokeWorkspaceCleanup({
      reason: failure.kind === "revoked" ? "revoked" : "other",
      mode: session?.mode ?? "file",
      backing: session?.mode === "project" ? session.backing : undefined,
      hasVirtualFolder,
      dirtyVirtualCount: cleanupPlan.keepDirty.length,
      reloadAlreadyPending: Boolean(pendingReload)
    });
    if (decision.action !== "reload") {
      void vscode.window.showWarningMessage(failure.userMessage);
      return;
    }
    let confirmation: "not-required" | "accepted" | "cancelled" = "not-required";
    if (decision.needsConfirmation) {
      const choice = await vscode.window.showWarningMessage(
        `${failure.userMessage} ${ACCESS_REVOKED_RELOAD_PROMPT}`,
        { modal: true },
        "Reload Window",
        "Keep Unsaved Tabs"
      );
      confirmation = choice === "Reload Window" ? "accepted" : "cancelled";
    }
    if (!shouldExecuteRevokeReload(decision, confirmation)) {
      if (confirmation === "cancelled") {
        return;
      }
      void vscode.window.showWarningMessage(failure.userMessage);
      return;
    }
    if (session) {
      await this.context.globalState.update(REVOKE_RELOAD_KEY, {
        sessionId: session.sessionId,
        message: failure.userMessage
      });
    }
    try {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    } catch {
      await this.context.globalState.update(REVOKE_RELOAD_KEY, undefined);
      void vscode.window.showWarningMessage(failure.userMessage);
    }
  }

  private async rememberBlockedSession(sessionId: string): Promise<void> {
    const blocked = parseBlockedSessions(
      this.context.globalState.get(BLOCKED_SESSIONS_KEY)
    );
    await this.context.globalState.update(
      BLOCKED_SESSIONS_KEY,
      withSessionBlocked(blocked, sessionId)
    );
  }

  private async closeCleanVirtualEditors(
    sessionId: string
  ): Promise<ReturnType<typeof planVirtualDocumentCleanup>> {
    const plan = planVirtualDocumentCleanup(
      vscode.workspace.textDocuments.map((document) => ({
        uri: document.uri.toString(),
        scheme: document.uri.scheme,
        authority: document.uri.authority,
        dirty: document.isDirty
      })),
      sessionId
    );
    for (const uri of plan.close) {
      const document = vscode.workspace.textDocuments.find(
        (item) => item.uri.toString() === uri
      );
      if (!document) {
        continue;
      }
      await vscode.window.showTextDocument(document, {
        preview: true,
        preserveFocus: true
      });
      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    }
    return plan;
  }

  private failConnect(
    session: ActiveSession,
    sessionId: string,
    serverUrl: string,
    error: unknown
  ): void {
    if (this.endingSession) {
      return;
    }
    const classified = classifyAccessFailure(error, this.access?.state.denyCode);
    if (classified.isAccessControl) {
      void this.endSessionDueToAccess(classified, session);
      return;
    }
    if (this.session?.provider === session.provider) {
      this.session = undefined;
    }
    void this.disposeFailedSession(session, sessionId, serverUrl, classified.userMessage);
  }

  private async disposeFailedSession(
    session: ActiveSession,
    sessionId: string,
    serverUrl: string,
    error: unknown
  ): Promise<void> {
    if (session.mode === "project") {
      await session.project?.flushPending();
    } else {
      await DocumentBinding.flush();
    }
    session.presence.dispose();
    session.project?.dispose();
    session.binding?.dispose();
    this.protection.detach();
    this.detachAccess();
    this.fileSystem?.unbind();
    if (session.mode === "project" && session.backing === "virtual") {
      this.fileSystem?.markPending(sessionId);
    }
    session.provider.destroy();
    session.ydoc.destroy();
    this.collaboratorsView.reset();
    this.locksView.reset();
    this.statusBar.setState({
      status: "error",
      sessionId,
      message: errorMessage(error)
    });
    void vscode.window.showErrorMessage(errorMessage(error));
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
      remotes,
      fingerprint: this.access?.state.fingerprint,
      accessRole: this.access?.state.role,
      pending: this.access?.state.pending ?? [],
      accessStatus: this.access?.state.status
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

  private async attachAccess(
    provider: WebsocketProvider,
    sessionId: string,
    displayName: string,
    invitation: string
  ): Promise<void> {
    this.detachAccess();
    const identity = await loadOrCreateDeviceIdentity(this.context.secrets);
    this.access = new AccessController(
      this.context.secrets,
      identity,
      sessionId,
      displayName,
      invitation
    );
    this.accessListener = this.access.onChange(() => {
      void this.handleAccessChange();
    });
    this.access.attach(provider);
  }

  private detachAccess(): void {
    this.accessListener?.dispose();
    this.accessListener = undefined;
    this.access?.detach();
    this.access = undefined;
    this.promptedRequests.clear();
  }

  private async handleAccessChange(): Promise<void> {
    const access = this.access;
    const current = this.session;
    if (!access) {
      return;
    }
    if (access.state.status === "denied") {
      const classified = classifyAccessFailure(
        access.state.deniedReason,
        access.state.denyCode
      );
      await this.endSessionDueToAccess(classified, current);
      return;
    }
    if (access.state.status === "pending" && current) {
      this.statusBar.setState({
        status: "connecting",
        sessionId: current.sessionId,
        message: `Waiting for host approval · ${access.state.fingerprint}`
      });
    }
    if (access.isAdmitted && current) {
      current.presence.setConnection("connected");
    }
    this.refreshPresenceUi();
    if (!access.isHost) {
      return;
    }
    for (const pending of access.state.pending) {
      if (this.promptedRequests.has(pending.participantId)) {
        continue;
      }
      this.promptedRequests.add(pending.participantId);
      void this.promptHostApproval(pending);
    }
  }

  private async promptHostApproval(pending: AccessRosterEntry): Promise<void> {
    const stillPending = this.access?.state.pending.some(
      (item) => item.participantId === pending.participantId
    );
    if (!stillPending) {
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      `${pending.displayName} wants to join ${this.session?.sessionId ?? "this session"}.\nFingerprint: ${pending.fingerprint}\n\n${IDENTITY_WARNING}`,
      { modal: true },
      "Approve",
      "Deny"
    );
    if (!this.access?.isHost) {
      return;
    }
    if (choice === "Approve") {
      this.access.approve(pending.participantId);
      return;
    }
    if (choice === "Deny") {
      this.access.deny(pending.participantId);
    }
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
    const relative = current.project?.relativePath(document.uri);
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

function providerShouldConnect(provider: WebsocketProvider): boolean {
  return (provider as unknown as { shouldConnect?: boolean }).shouldConnect !== false;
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
    if (!providerShouldConnect(provider)) {
      reject(new Error("Session connection was stopped."));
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

    const onStatus = (event: { status: string }) => {
      if (event.status === "disconnected" && !providerShouldConnect(provider)) {
        cleanup();
        reject(new Error("Session connection was stopped."));
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      provider.off("sync", onSync);
      provider.off("status", onStatus);
    };

    provider.on("sync", onSync);
    provider.on("status", onStatus);
    if (provider.synced) {
      cleanup();
      resolve();
    }
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
