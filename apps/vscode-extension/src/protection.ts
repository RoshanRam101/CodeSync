import {
  DEFAULT_LOCK_LEASE_MS,
  DEFAULT_LOCK_RENEW_MS,
  FILE_SESSION_LOCK_ID,
  changeViolatesLock,
  colorWithAlpha,
  contentChangeSpan,
  decodeLockMessage,
  decodeRange,
  encodeLockMessage,
  encodeRange,
  evaluateFsOp,
  findEntryById,
  generateRequestId,
  peekMessageType,
  MESSAGE_LOCK,
  type ContentChange,
  type EditingLock,
  type FsOpKind,
  type LockMessage,
  type LockView
} from "@codesync/shared";
import * as vscode from "vscode";
import type { WebsocketProvider } from "y-websocket";
import type * as Y from "yjs";
import type { EditGuard } from "./documentBinding.js";

export interface ProtectionSnapshot {
  ownerId?: string;
  protectionEnabled: boolean;
  locks: LockView[];
  leaseMs: number;
  renewMs: number;
  now: number;
}

type PendingRequest = {
  resolve: (message: LockMessage) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface FsOpResult {
  ok: boolean;
  reason?: string;
}

export interface FsAuthority {
  isProtectionEnabled(): boolean;
  previewFsOp(op: FsOpKind, from: string): FsOpResult;
  requestFsOp(op: FsOpKind, from: string, to?: string): Promise<FsOpResult>;
  notifyFsBlocked(reason: string): void;
}

type ProviderSocket = {
  onmessage: ((event: { data: unknown }) => void) | null;
  send: (data: Uint8Array) => void;
  readyState: number;
};

/**
 * Client for the server-authoritative lock protocol. y-websocket ignores
 * unknown message types, so this wraps `provider.ws.onmessage`.
 */
export class ProtectionController implements vscode.Disposable, EditGuard {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly decorationTypes = new Map<string, vscode.TextEditorDecorationType>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly wrapped = new WeakSet<object>();
  private disposed = false;
  private provider: WebsocketProvider | undefined;
  private ydoc: Y.Doc | undefined;
  private statusHandler: ((event: { status: string }) => void) | undefined;
  private renewTimer: ReturnType<typeof setInterval> | undefined;
  private renderTimer: ReturnType<typeof setInterval> | undefined;
  private snapshot: ProtectionSnapshot = emptySnapshot();
  private lastBlockedAt = 0;
  fileIdForEditor: ((editor: vscode.TextEditor) => string | undefined) | undefined;

  constructor(private readonly onChange: () => void) {
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.renderDecorations()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.renderDecorations())
    );
  }

  get state(): ProtectionSnapshot {
    return this.snapshot;
  }

  get ownerId(): string | undefined {
    return this.snapshot.ownerId;
  }

  attach(provider: WebsocketProvider, ydoc: Y.Doc): void {
    this.detachSocket();
    this.provider = provider;
    this.ydoc = ydoc;
    this.statusHandler = (event: { status: string }) => {
      if (event.status === "connected") {
        this.hookSocket();
      }
    };
    provider.on("status", this.statusHandler);
    this.hookSocket();
    this.renewTimer = setInterval(() => this.renewOwned(), this.snapshot.renewMs);
    this.renderTimer = setInterval(() => this.renderDecorations(), 5_000);
  }

  detach(): void {
    this.detachSocket();
    this.snapshot = emptySnapshot();
    this.clearDecorations();
    this.onChange();
  }

  isProtectionEnabled(): boolean {
    return this.snapshot.protectionEnabled;
  }

  previewFsOp(op: FsOpKind, from: string): FsOpResult {
    if (!this.snapshot.protectionEnabled || !this.ydoc) {
      return { ok: true };
    }
    return evaluateFsOp(
      this.snapshot.locks,
      this.ydoc,
      this.snapshot.ownerId ?? "",
      op,
      from
    );
  }

  async requestFsOp(
    op: FsOpKind,
    from: string,
    to?: string
  ): Promise<FsOpResult> {
    if (!this.snapshot.protectionEnabled) {
      return { ok: true };
    }
    const requestId = generateRequestId();
    const reply = await this.requestMessage({
      type: "fs-op",
      requestId,
      op,
      from,
      to
    });
    if (!reply || reply.type !== "fs-result") {
      return {
        ok: false,
        reason: "The server did not confirm the file operation."
      };
    }
    return { ok: reply.ok, reason: reply.reason };
  }

  notifyFsBlocked(reason: string): void {
    this.notifyBlocked(reason);
    void vscode.window.showWarningMessage(`CodeSync: ${reason}`);
  }

  allowLocalEdit(fileId: string, changes: ContentChange[]): boolean {
    if (!this.snapshot.protectionEnabled || !this.ydoc) {
      return true;
    }
    const ownerId = this.snapshot.ownerId ?? "";
    for (const change of changes) {
      const inspected = { fileId, span: contentChangeSpan(change) };
      for (const lock of this.snapshot.locks) {
        if (changeViolatesLock(inspected, lock, this.ydoc, ownerId)) {
          this.notifyBlocked(
            lock.kind === "file"
              ? `${lock.ownerName} has locked this file.`
              : `${lock.ownerName} has locked that range.`
          );
          return false;
        }
      }
    }
    return true;
  }

  async enable(): Promise<void> {
    if (!(await this.requireSession())) {
      return;
    }
    this.send({ type: "enable" });
  }

  async disable(): Promise<void> {
    if (!(await this.requireSession())) {
      return;
    }
    this.send({ type: "disable" });
  }

  async lockCurrentFile(fileId: string | undefined): Promise<void> {
    if (!(await this.ensureProtectionEnabled())) {
      return;
    }
    if (!fileId) {
      await vscode.window.showInformationMessage(
        "Open a shared file before locking it."
      );
      return;
    }
    const result = await this.request({
      type: "acquire",
      requestId: generateRequestId(),
      fileId,
      kind: "file"
    });
    await this.reportResult(result, "Locked the current file.");
  }

  async lockSelection(
    fileId: string | undefined,
    document: vscode.TextDocument | undefined,
    selection: vscode.Selection | undefined,
    ytext: Y.Text | undefined
  ): Promise<void> {
    if (!(await this.ensureProtectionEnabled())) {
      return;
    }
    if (!fileId || !document || !selection || !ytext) {
      await vscode.window.showInformationMessage(
        "Select lines in a shared file before locking them."
      );
      return;
    }
    const rangeOffsets = selectionToLineOffsets(document, selection);
    if (rangeOffsets.end <= rangeOffsets.start) {
      await vscode.window.showInformationMessage(
        "Select at least one character or line to lock."
      );
      return;
    }
    const result = await this.request({
      type: "acquire",
      requestId: generateRequestId(),
      fileId,
      kind: "range",
      range: encodeRange(ytext, rangeOffsets.start, rangeOffsets.end)
    });
    await this.reportResult(result, "Locked the selected lines.");
  }

  async unlockMyFile(fileId: string | undefined): Promise<void> {
    if (!(await this.ensureProtectionEnabled())) {
      return;
    }
    if (!fileId) {
      await vscode.window.showInformationMessage("Open a shared file first.");
      return;
    }
    const mine = this.ownedLocks().filter((lock) => lock.fileId === fileId);
    if (mine.length === 0) {
      await vscode.window.showInformationMessage(
        "You do not hold a lock on this file."
      );
      return;
    }
    for (const lock of mine) {
      this.send({ type: "release", lockId: lock.lockId });
    }
  }

  async unlockMySelection(
    fileId: string | undefined,
    document: vscode.TextDocument | undefined,
    selection: vscode.Selection | undefined
  ): Promise<void> {
    if (!(await this.ensureProtectionEnabled())) {
      return;
    }
    if (!fileId || !document || !selection) {
      await vscode.window.showInformationMessage(
        "Select a locked range that you own, or use Unlock My File."
      );
      return;
    }
    const offsets = selectionToLineOffsets(document, selection);
    const mine = this.ownedLocks().filter((lock) => {
      if (lock.fileId !== fileId) {
        return false;
      }
      return rangeTouches(lock, this.ydoc, offsets.start, offsets.end);
    });
    if (mine.length === 0) {
      await vscode.window.showInformationMessage(
        "You do not hold a lock on this selection."
      );
      return;
    }
    for (const lock of mine) {
      this.send({ type: "release", lockId: lock.lockId });
    }
  }

  async showActiveLocks(): Promise<void> {
    if (!this.provider) {
      await vscode.window.showInformationMessage(
        "Start or join a CodeSync session to see locks."
      );
      return;
    }
    if (!this.snapshot.protectionEnabled) {
      await vscode.window.showInformationMessage(
        "Protected editing is off. Enable it to reserve files or ranges."
      );
      return;
    }
    const items = this.snapshot.locks.map((lock) => {
      const remaining = Math.max(0, lock.expiresAt - Date.now());
      const path = this.lockPath(lock.fileId);
      const mine = lock.ownerId === this.snapshot.ownerId ? "you" : lock.ownerName;
      return {
        label: lock.kind === "file" ? `$(lock) ${path}` : `$(symbol-ruler) ${path}`,
        description: `${mine} · ${formatRemaining(remaining)}`,
        detail: lock.kind === "file" ? "Whole file" : "Selected range"
      };
    });
    if (items.length === 0) {
      await vscode.window.showInformationMessage("No active locks in this session.");
      return;
    }
    await vscode.window.showQuickPick(items, {
      title: "CodeSync active locks",
      placeHolder: "Locks are session-scoped and expire if the owner disconnects"
    });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.detach();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
    }
    this.pending.clear();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private async ensureProtectionEnabled(): Promise<boolean> {
    if (!(await this.requireSession())) {
      return false;
    }
    if (this.snapshot.protectionEnabled) {
      return true;
    }
    const choice = await vscode.window.showInformationMessage(
      "Protected editing is off. Locks are optional and session-wide — enable them for everyone in this session?",
      "Enable Protected Editing"
    );
    if (choice !== "Enable Protected Editing") {
      return false;
    }
    this.send({ type: "enable" });
    await waitFor(() => this.snapshot.protectionEnabled, 2_000);
    return this.snapshot.protectionEnabled;
  }

  private async requireSession(): Promise<boolean> {
    if (this.provider && this.ydoc) {
      return true;
    }
    await vscode.window.showInformationMessage(
      "Start or join a CodeSync session first."
    );
    return false;
  }

  private async reportResult(
    result: Extract<LockMessage, { type: "result" }> | undefined,
    okMessage: string
  ): Promise<void> {
    if (!result) {
      await vscode.window.showWarningMessage(
        "The server did not confirm the lock request."
      );
      return;
    }
    if (!result.ok) {
      await vscode.window.showWarningMessage(result.reason ?? "Lock request denied.");
      return;
    }
    vscode.window.setStatusBarMessage(`CodeSync: ${okMessage}`, 2_500);
  }

  private ownedLocks(): LockView[] {
    const ownerId = this.snapshot.ownerId;
    if (!ownerId) {
      return [];
    }
    return this.snapshot.locks.filter((lock) => lock.ownerId === ownerId);
  }

  private renewOwned(): void {
    const ids = this.ownedLocks().map((lock) => lock.lockId);
    if (ids.length === 0) {
      return;
    }
    this.send({ type: "renew", lockIds: ids });
  }

  private hookSocket(): void {
    const ws = providerSocket(this.provider);
    if (!ws || this.wrapped.has(ws)) {
      return;
    }
    this.wrapped.add(ws);
    const previous = ws.onmessage;
    ws.onmessage = (event: { data: unknown }) => {
      const data = toBytes(event.data);
      if (data && peekMessageType(data) === MESSAGE_LOCK) {
        const message = decodeLockMessage(data);
        if (message) {
          this.onLockMessage(message);
        }
        return;
      }
      if (typeof previous === "function") {
        previous.call(ws, event);
      }
    };
  }

  private onLockMessage(message: LockMessage): void {
    if (message.type === "hello") {
      this.snapshot = {
        ...this.snapshot,
        ownerId: message.ownerId,
        leaseMs: message.leaseMs,
        renewMs: message.renewMs
      };
      if (this.renewTimer) {
        clearInterval(this.renewTimer);
        this.renewTimer = setInterval(() => this.renewOwned(), message.renewMs);
      }
      this.onChange();
      return;
    }
    if (message.type === "state") {
      this.snapshot = {
        ...this.snapshot,
        protectionEnabled: message.protectionEnabled,
        locks: message.locks,
        now: message.now
      };
      this.renderDecorations();
      this.onChange();
      return;
    }
    if (message.type === "result" || message.type === "fs-result") {
      const pending = this.pending.get(message.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.requestId);
        pending.resolve(message);
      }
      return;
    }
    if (message.type === "rejected-update") {
      this.notifyBlocked(message.reason);
    }
  }

  private notifyBlocked(reason: string): void {
    const now = Date.now();
    if (now - this.lastBlockedAt < 1_500) {
      return;
    }
    this.lastBlockedAt = now;
    vscode.window.setStatusBarMessage(`CodeSync: ${reason}`, 3_000);
  }

  private send(message: LockMessage): void {
    const ws = providerSocket(this.provider);
    if (!ws || ws.readyState !== 1) {
      return;
    }
    ws.send(encodeLockMessage(message));
  }

  private request(
    message: Extract<LockMessage, { type: "acquire" }>
  ): Promise<Extract<LockMessage, { type: "result" }> | undefined> {
    return this.requestMessage(message).then((reply) =>
      reply?.type === "result" ? reply : undefined
    );
  }

  private requestMessage(
    message: Extract<LockMessage, { type: "acquire" | "fs-op" }>
  ): Promise<LockMessage | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(message.requestId);
        resolve(undefined);
      }, 4_000);
      this.pending.set(message.requestId, { resolve, timer });
      this.send(message);
    });
  }

  private lockPath(fileId: string): string {
    if (!this.ydoc || fileId === FILE_SESSION_LOCK_ID) {
      return fileId === FILE_SESSION_LOCK_ID ? "this file" : fileId;
    }
    return findEntryById(this.ydoc, fileId)?.path ?? fileId;
  }

  private renderDecorations(): void {
    this.clearDecorations();
    if (!this.snapshot.protectionEnabled || !this.ydoc) {
      return;
    }
    for (const editor of vscode.window.visibleTextEditors) {
      const fileId = this.fileIdForEditor?.(editor);
      if (!fileId) {
        continue;
      }
      const locks = this.snapshot.locks.filter((lock) => lock.fileId === fileId);
      for (const lock of locks) {
        const type = this.decorationFor(lock);
        editor.setDecorations(type, decorationRanges(editor.document, lock, this.ydoc));
      }
    }
  }

  private decorationFor(lock: LockView): vscode.TextEditorDecorationType {
    const existing = this.decorationTypes.get(lock.lockId);
    if (existing) {
      return existing;
    }
    const type = vscode.window.createTextEditorDecorationType({
      backgroundColor: colorWithAlpha(lock.ownerColor, 0.18),
      borderColor: lock.ownerColor,
      borderWidth: "0 0 0 2px",
      borderStyle: "solid",
      overviewRulerColor: lock.ownerColor,
      overviewRulerLane: vscode.OverviewRulerLane.Right,
      isWholeLine: lock.kind === "range"
    });
    this.decorationTypes.set(lock.lockId, type);
    return type;
  }

  private clearDecorations(): void {
    for (const type of this.decorationTypes.values()) {
      type.dispose();
    }
    this.decorationTypes.clear();
  }

  private detachSocket(): void {
    if (this.provider && this.statusHandler) {
      this.provider.off("status", this.statusHandler);
    }
    this.provider = undefined;
    this.ydoc = undefined;
    this.statusHandler = undefined;
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = undefined;
    }
    if (this.renderTimer) {
      clearInterval(this.renderTimer);
      this.renderTimer = undefined;
    }
  }
}

export function selectionToLineOffsets(
  document: vscode.TextDocument,
  selection: vscode.Selection
): { start: number; end: number } {
  const startLine = Math.min(selection.start.line, selection.end.line);
  const endLine = Math.max(selection.start.line, selection.end.line);
  const start = document.offsetAt(new vscode.Position(startLine, 0));
  const end = document.offsetAt(document.lineAt(endLine).range.end);
  return { start, end };
}

function emptySnapshot(): ProtectionSnapshot {
  return {
    protectionEnabled: false,
    locks: [],
    leaseMs: DEFAULT_LOCK_LEASE_MS,
    renewMs: DEFAULT_LOCK_RENEW_MS,
    now: Date.now()
  };
}

function decorationRanges(
  document: vscode.TextDocument,
  lock: EditingLock,
  ydoc: Y.Doc
): vscode.DecorationOptions[] {
  const remaining = Math.max(0, lock.expiresAt - Date.now());
  const hover = `${lock.kind === "file" ? "File" : "Range"} locked · ${formatRemaining(remaining)} left`;
  if (lock.kind === "file") {
    return [
      {
        range: new vscode.Range(
          new vscode.Position(0, 0),
          document.positionAt(document.getText().length)
        ),
        hoverMessage: hover
      }
    ];
  }
  const decoded = decodeRange(ydoc, lock.range);
  if (!decoded) {
    return [];
  }
  return [
    {
      range: new vscode.Range(
        document.positionAt(decoded.start),
        document.positionAt(decoded.end)
      ),
      hoverMessage: hover
    }
  ];
}

function rangeTouches(
  lock: LockView,
  ydoc: Y.Doc | undefined,
  start: number,
  end: number
): boolean {
  if (lock.kind === "file") {
    return true;
  }
  if (!ydoc) {
    return false;
  }
  const decoded = decodeRange(ydoc, lock.range);
  if (!decoded) {
    return false;
  }
  return start < decoded.end && decoded.start < end;
}

function providerSocket(provider: WebsocketProvider | undefined): ProviderSocket | null {
  if (!provider) {
    return null;
  }
  return (provider as unknown as { ws?: ProviderSocket }).ws ?? null;
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(data)) {
    return new Uint8Array(data);
  }
  return null;
}

function formatRemaining(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  return `${Math.round(seconds / 60)}m`;
}

function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (predicate() || Date.now() - started >= timeoutMs) {
        resolve();
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}
