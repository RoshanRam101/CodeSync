import {
  CODESYNC_URI_SCHEME,
  MAX_FILE_BYTES,
  deleteEntry,
  ensureFileText,
  findEntryByPath,
  getFileText,
  listVirtualChildren,
  relativeFromVirtualParts,
  renameEntry,
  syncYTextToString,
  uniqueEntriesByPath,
  upsertDir,
  upsertFile,
  type FsAuthority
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
 */
export class CodeSyncFileSystem implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;
  private session: VirtualFsSession | undefined;
  private applying = false;
  private disposed = false;
  private entryObserver: (() => void) | undefined;
  private readonly textObservers = new Map<
    string,
    (event: Y.YTextEvent, tx: Y.Transaction) => void
  >();

  get sessionId(): string | undefined {
    return this.session?.sessionId;
  }

  bind(session: VirtualFsSession): void {
    this.unbind();
    this.session = session;
    this.observeEntries();
    this.observeAllTexts();
  }

  unbind(): void {
    this.unobserve();
    this.session = undefined;
  }

  rootUri(sessionId = this.session?.sessionId): vscode.Uri | undefined {
    if (!sessionId) {
      return undefined;
    }
    return vscode.Uri.from({
      scheme: CODESYNC_URI_SCHEME,
      authority: sessionId,
      path: "/"
    });
  }

  uriFor(relativePath: string, sessionId = this.session?.sessionId): vscode.Uri | undefined {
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
    if (relative === "") {
      return directoryStat();
    }
    const entry = findEntryByPath(this.requireDoc(), relative);
    if (!entry) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    if (entry.kind === "dir") {
      return directoryStat();
    }
    const text = getFileText(this.requireDoc(), entry.id)?.toString() ?? "";
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: 0,
      size: Buffer.byteLength(text, "utf8")
    };
  }

  readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    const relative = this.requirePath(uri);
    if (relative !== "") {
      const entry = findEntryByPath(this.requireDoc(), relative);
      if (!entry || entry.kind !== "dir") {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
    }
    return listVirtualChildren(uniqueEntriesByPath(this.requireDoc()), relative).map(
      (child) => [
        child.name,
        child.kind === "dir" ? vscode.FileType.Directory : vscode.FileType.File
      ]
    );
  }

  readFile(uri: vscode.Uri): Uint8Array {
    const relative = this.requirePath(uri);
    if (relative === "") {
      throw vscode.FileSystemError.FileIsADirectory(uri);
    }
    const entry = findEntryByPath(this.requireDoc(), relative);
    if (!entry) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    if (entry.kind === "dir") {
      throw vscode.FileSystemError.FileIsADirectory(uri);
    }
    if (entry.binary || entry.omitted) {
      return new Uint8Array();
    }
    const text = getFileText(this.requireDoc(), entry.id)?.toString() ?? "";
    return new TextEncoder().encode(text);
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean }
  ): Promise<void> {
    const relative = this.requirePath(uri);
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
    if (!this.session) {
      throw vscode.FileSystemError.Unavailable(
        "No CodeSync virtual workspace is connected."
      );
    }
    return this.session.ydoc;
  }

  private requirePath(uri: vscode.Uri): string {
    if (uri.scheme !== CODESYNC_URI_SCHEME) {
      throw vscode.FileSystemError.Unavailable(uri);
    }
    const sessionId = this.session?.sessionId;
    if (!sessionId) {
      throw vscode.FileSystemError.Unavailable(
        "No CodeSync virtual workspace is connected."
      );
    }
    const relative = relativeFromVirtualParts(sessionId, uri.authority, uri.path);
    if (relative === null) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return relative;
  }

  private observeEntries(): void {
    const ydoc = this.session?.ydoc;
    if (!ydoc) {
      return;
    }
    let previous = pathsOf(ydoc);
    this.entryObserver = () => {
      if (this.applying) {
        previous = pathsOf(ydoc);
        this.observeAllTexts();
        return;
      }
      const next = pathsOf(ydoc);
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
        if (!current) {
          return;
        }
        const uri = this.uriFor(current.path);
        if (!uri) {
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

function pathsOf(ydoc: Y.Doc): Set<string> {
  return new Set(uniqueEntriesByPath(ydoc).map((entry) => entry.path));
}
