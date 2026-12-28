import {
  CODESYNC_URI_SCHEME,
  MAX_FILE_BYTES,
  VIRTUAL_RESUME_KEY,
  VirtualProjectStore,
  deleteEntry,
  decodeVirtualAuthority,
  ensureFileText,
  findEntryByPath,
  findVirtualFolderAuthority,
  getFileText,
  renameEntry,
  syncYTextToString,
  uniqueEntriesByPath,
  upsertDir,
  upsertFile,
  type FsAuthority,
  type VirtualResumeState
} from "@codesync/shared";
import * as vscode from "vscode";
import type * as Y from "yjs";

export interface VirtualFsSession {
  sessionId: string;
  ydoc: Y.Doc;
  fsAuthority?: FsAuthority;
}

/**
 * Yjs-backed virtual filesystem. The joiner's local disk is never used
 * as storage. VS Code talks to this provider; the provider talks to the
 * shared project document.
 *
 * Adding a codesync:// folder converts a single-folder window into a
 * multi-root workspace and reloads the extension. Until Yjs rebinds,
 * the root still stats as an empty directory so Explorer does not fail
 * with "No CodeSync virtual workspace is connected."
 */
export class CodeSyncFileSystem implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;
  readonly store = new VirtualProjectStore();
  private session: VirtualFsSession | undefined;
  private applying = false;
  private disposed = false;
  private entryObserver: (() => void) | undefined;
  private readonly textObservers = new Map<
    string,
    (event: Y.YTextEvent, tx: Y.Transaction) => void
  >();

  get sessionId(): string | undefined {
    return this.store.boundSessionId ?? this.store.expectedSessionId;
  }

  markPending(sessionId: string): void {
    this.store.markPending(sessionId);
  }

  markPendingFromWorkspace(): string | undefined {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
      scheme: folder.uri.scheme,
      authority: folder.uri.authority
    }));
    const sessionId = findVirtualFolderAuthority(folders);
    if (sessionId) {
      this.store.markPending(sessionId);
    }
    return sessionId;
  }

  bind(session: VirtualFsSession): void {
    this.unobserve();
    this.session = session;
    this.store.bind(session.sessionId, session.ydoc);
    this.observeEntries();
    this.observeAllTexts();
    this.notifyTree();
  }

  unbind(): void {
    this.unobserve();
    this.session = undefined;
    this.store.unbind();
  }

  tombstone(sessionId: string, reason: string): void {
    this.unobserve();
    this.session = undefined;
    this.store.tombstone(sessionId, reason);
  }

  clear(): void {
    this.unbind();
    this.store.clear();
  }

  rootUri(sessionId = this.sessionId): vscode.Uri | undefined {
    if (!sessionId) {
      return undefined;
    }
    return vscode.Uri.from({
      scheme: CODESYNC_URI_SCHEME,
      authority: sessionId,
      path: "/"
    });
  }

  uriFor(relativePath: string, sessionId = this.sessionId): vscode.Uri | undefined {
    const root = this.rootUri(sessionId);
    if (!root) {
      return undefined;
    }
    if (!relativePath) {
      return root;
    }
    return vscode.Uri.from({
      scheme: CODESYNC_URI_SCHEME,
      authority: sessionId,
      path: `/${relativePath}`
    });
  }

  watch(
    _uri: vscode.Uri,
    _options: { readonly recursive: boolean; readonly excludes: readonly string[] }
  ): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const relative = this.requirePath(uri);
    const result = this.store.stat(relative);
    if (result === "closed") {
      throw vscode.FileSystemError.Unavailable(
        this.store.closeReason ?? "This CodeSync virtual workspace is no longer available."
      );
    }
    if (result === "pending-root" || (result && result.kind === "dir")) {
      return directoryStat();
    }
    if (result && result.kind === "file") {
      return {
        type: vscode.FileType.File,
        ctime: 0,
        mtime: 0,
        size: result.size
      };
    }
    if (!this.store.ready && this.store.expectedSessionId) {
      throw vscode.FileSystemError.Unavailable(
        "CodeSync is reconnecting the virtual workspace…"
      );
    }
    throw vscode.FileSystemError.FileNotFound(uri);
  }

  readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    const relative = this.requirePath(uri);
    const result = this.store.readDirectory(relative);
    if (result === "closed") {
      throw vscode.FileSystemError.Unavailable(
        this.store.closeReason ?? "This CodeSync virtual workspace is no longer available."
      );
    }
    if (result === "pending") {
      return [];
    }
    if (!result) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return result.map((child) => [
      child.name,
      child.kind === "dir" ? vscode.FileType.Directory : vscode.FileType.File
    ]);
  }

  readFile(uri: vscode.Uri): Uint8Array {
    const relative = this.requirePath(uri);
    const result = this.store.readFile(relative);
    if (result === "closed") {
      throw vscode.FileSystemError.Unavailable(
        this.store.closeReason ?? "This CodeSync virtual workspace is no longer available."
      );
    }
    if (result === "pending") {
      throw vscode.FileSystemError.Unavailable(
        "CodeSync is reconnecting the virtual workspace…"
      );
    }
    if (result === null) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return new TextEncoder().encode(result);
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean }
  ): Promise<void> {
    const relative = this.requirePath(uri);
    this.requireReady();
    if (relative === "") {
      throw vscode.FileSystemError.FileIsADirectory(uri);
    }
    if (content.byteLength > MAX_FILE_BYTES) {
      throw vscode.FileSystemError.NoPermissions(
        `CodeSync files cannot exceed ${MAX_FILE_BYTES} bytes.`
      );
    }
    const ydoc = this.requireDoc();
    const existing = findEntryByPath(ydoc, relative);
    if (!existing && !options.create) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    if (existing && !options.overwrite) {
      throw vscode.FileSystemError.FileExists(uri);
    }
    if (existing?.kind === "dir") {
      throw vscode.FileSystemError.FileIsADirectory(uri);
    }
    if (existing?.binary || existing?.omitted) {
      throw vscode.FileSystemError.NoPermissions(uri);
    }
    const next = new TextDecoder().decode(content);
    this.applying = true;
    try {
      if (!existing) {
        upsertFile(ydoc, relative, { content: next, replace: true });
      } else {
        syncYTextToString(ensureFileText(ydoc, existing.id), ydoc, next);
      }
    } finally {
      this.applying = false;
    }
  }

  createDirectory(uri: vscode.Uri): void {
    const relative = this.requirePath(uri);
    this.requireReady();
    if (relative === "") {
      return;
    }
    this.applying = true;
    try {
      const created = upsertDir(this.requireDoc(), relative);
      if (!created) {
        throw vscode.FileSystemError.FileExists(uri);
      }
    } finally {
      this.applying = false;
    }
  }

  async delete(uri: vscode.Uri): Promise<void> {
    const relative = this.requirePath(uri);
    this.requireReady();
    if (relative === "") {
      throw vscode.FileSystemError.NoPermissions(uri);
    }
    const authority = this.session?.fsAuthority;
    if (authority?.isProtectionEnabled()) {
      const result = await authority.requestFsOp("delete", relative);
      if (!result.ok) {
        authority.notifyFsBlocked(
          result.reason ?? "That file is locked by another collaborator."
        );
        throw vscode.FileSystemError.NoPermissions(result.reason ?? uri.toString());
      }
      return;
    }
    this.applying = true;
    try {
      deleteEntry(this.requireDoc(), relative);
    } finally {
      this.applying = false;
    }
  }

  async rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: { overwrite: boolean }
  ): Promise<void> {
    const from = this.requirePath(oldUri);
    const to = this.requirePath(newUri);
    this.requireReady();
    if (!from || !to) {
      throw vscode.FileSystemError.FileNotFound();
    }
    const ydoc = this.requireDoc();
    const occupant = findEntryByPath(ydoc, to);
    if (occupant && !options.overwrite) {
      throw vscode.FileSystemError.FileExists(newUri);
    }
    const authority = this.session?.fsAuthority;
    if (authority?.isProtectionEnabled()) {
      const result = await authority.requestFsOp("rename", from, to);
      if (!result.ok) {
        authority.notifyFsBlocked(
          result.reason ?? "That file is locked by another collaborator."
        );
        throw vscode.FileSystemError.NoPermissions(result.reason ?? from);
      }
      return;
    }
    this.applying = true;
    try {
      const renamed = renameEntry(ydoc, from, to);
      if (!renamed.ok) {
        throw vscode.FileSystemError.Unavailable(renamed.reason ?? "Rename failed");
      }
    } finally {
      this.applying = false;
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unbind();
    this.emitter.dispose();
  }

  private requireDoc(): Y.Doc {
    const ydoc = this.session?.ydoc;
    if (!ydoc) {
      throw vscode.FileSystemError.Unavailable(
        this.store.closeReason ??
          (this.store.expectedSessionId
            ? "CodeSync is reconnecting the virtual workspace…"
            : "No CodeSync virtual workspace is connected.")
      );
    }
    return ydoc;
  }

  private requireReady(): void {
    if (this.store.closed) {
      throw vscode.FileSystemError.Unavailable(
        this.store.closeReason ?? "This CodeSync virtual workspace is no longer available."
      );
    }
    if (!this.store.ready) {
      throw vscode.FileSystemError.Unavailable(
        "CodeSync is reconnecting the virtual workspace…"
      );
    }
  }

  private requirePath(uri: vscode.Uri): string {
    if (uri.scheme !== CODESYNC_URI_SCHEME) {
      throw vscode.FileSystemError.Unavailable(uri);
    }
    const resolved = this.store.resolve(uri.authority, uri.path);
    if (!resolved.ok) {
      if (resolved.reason === "unbound") {
        throw vscode.FileSystemError.Unavailable(
          "No CodeSync virtual workspace is connected."
        );
      }
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return resolved.relative;
  }

  private notifyTree(): void {
    const root = this.rootUri();
    if (root) {
      this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri: root }]);
    }
    for (const path of this.store.treePaths()) {
      const uri = this.uriFor(path);
      if (uri) {
        this.emitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
      }
    }
  }

  private observeEntries(): void {
    const ydoc = this.session?.ydoc;
    if (!ydoc) {
      return;
    }
    let previous = new Set(this.store.treePaths());
    this.entryObserver = () => {
      if (this.applying) {
        previous = new Set(this.store.treePaths());
        this.observeAllTexts();
        return;
      }
      const next = new Set(this.store.treePaths());
      const events: vscode.FileChangeEvent[] = [];
      for (const path of previous) {
        if (!next.has(path)) {
          const uri = this.uriFor(path);
          if (uri) {
            events.push({ type: vscode.FileChangeType.Deleted, uri });
          }
        }
      }
      for (const path of next) {
        const uri = this.uriFor(path);
        if (!uri) {
          continue;
        }
        if (!previous.has(path)) {
          events.push({ type: vscode.FileChangeType.Created, uri });
        } else {
          events.push({ type: vscode.FileChangeType.Changed, uri });
        }
      }
      previous = next;
      this.observeAllTexts();
      if (events.length > 0) {
        this.emitter.fire(events);
      }
    };
    ydoc.getMap("entries").observe(this.entryObserver);
  }

  private observeAllTexts(): void {
    const ydoc = this.session?.ydoc;
    if (!ydoc) {
      return;
    }
    for (const entry of uniqueEntriesByPath(ydoc)) {
      if (entry.kind !== "file" || entry.binary || entry.omitted) {
        continue;
      }
      if (this.textObservers.has(entry.id)) {
        continue;
      }
      const text = getFileText(ydoc, entry.id);
      if (!text) {
        continue;
      }
      const fileId = entry.id;
      const observer = (_event: Y.YTextEvent, tx: Y.Transaction): void => {
        if (this.applying || tx.origin === "codesync-local") {
          return;
        }
        const current = uniqueEntriesByPath(ydoc).find((item) => item.id === fileId);
        const uri = this.uriFor(current?.path ?? "");
        if (!uri || !current) {
          return;
        }
        const open = vscode.workspace.textDocuments.some(
          (document) => document.uri.toString() === uri.toString()
        );
        if (open) {
          return;
        }
        this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
      };
      text.observe(observer);
      this.textObservers.set(fileId, observer);
    }
  }

  private unobserve(): void {
    const ydoc = this.session?.ydoc;
    if (ydoc && this.entryObserver) {
      ydoc.getMap("entries").unobserve(this.entryObserver);
    }
    this.entryObserver = undefined;
    if (ydoc) {
      for (const [id, observer] of this.textObservers) {
        getFileText(ydoc, id)?.unobserve(observer);
      }
    }
    this.textObservers.clear();
  }
}

function directoryStat(): vscode.FileStat {
  return {
    type: vscode.FileType.Directory,
    ctime: 0,
    mtime: 0,
    size: 0
  };
}

export { VIRTUAL_RESUME_KEY, decodeVirtualAuthority };
export type { VirtualResumeState };
