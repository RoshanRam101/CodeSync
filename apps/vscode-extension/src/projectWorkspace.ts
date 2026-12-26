import {
  DEFAULT_EXCLUSIONS,
  LOCAL_ORIGIN,
  MAX_FILE_BYTES,
  deleteEntry,
  entriesAffectedByFsPath,
  findEntryByPath,
  formatHydrationTrace,
  getFileText,
  importLocalTree,
  isPathPrefix,
  isTextPath,
  looksBinary,
  matchExclude,
  missingFileTexts,
  normalizeRelativePath,
  planProjectMaterialize,
  planRemoteTextPersist,
  planRestoredDiskHydration,
  relativeFromAbsolute,
  renameEntry,
  uniqueEntriesByPath,
  upsertDir,
  upsertFile,
  type LocalFileSeed,
  type ProjectEntry
} from "@codesync/shared";
import * as vscode from "vscode";
import * as Y from "yjs";
import { DocumentBinding, type EditGuard } from "./documentBinding.js";
import type { FsAuthority } from "./protection.js";
import { PresenceController } from "./presence.js";

export class ProjectWorkspace implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly bindings = new Map<string, DocumentBinding>();
  private readonly known = new Map<string, ProjectEntry>();
  private applyingRemote = false;
  /** Ignore FS and manifest side effects until the first full hydrate finishes. */
  private paused = true;
  private disposed = false;
  private preserveExistingDisk = false;
  private manifestChain: Promise<void> = Promise.resolve();
  private persistChain: Promise<void> = Promise.resolve();
  private readonly pendingByUri = new Map<string, { uri: vscode.Uri; text: string }>();
  private textObservers = new Map<string, (event: Y.YTextEvent, tx: Y.Transaction) => void>();

  constructor(
    readonly root: vscode.Uri,
    readonly ydoc: Y.Doc,
    private readonly presence: PresenceController,
    private readonly exclusions: readonly string[] = DEFAULT_EXCLUSIONS,
    private readonly role: "host" | "joiner" = "joiner",
    private readonly editGuard?: EditGuard,
    private readonly fsAuthority?: FsAuthority,
    readonly backing: "disk" | "virtual" = "disk",
    private readonly unsyncedPaths: ReadonlySet<string> = new Set()
  ) {
    this.disposables.push(
      vscode.workspace.onDidCreateFiles((event) => {
        void this.onCreated(event.files);
      }),
      vscode.workspace.onWillRenameFiles((event) => {
        this.onWillRename(event);
      }),
      vscode.workspace.onWillDeleteFiles((event) => {
        this.onWillDelete(event);
      }),
      vscode.workspace.onDidDeleteFiles((event) => {
        void this.onDeleted(event.files);
      }),
      vscode.workspace.onDidRenameFiles((event) => {
        void this.onRenamed(event.files);
      }),
      vscode.workspace.onDidOpenTextDocument((document) => {
        void this.bindIfShared(document);
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.syncActiveEditor(editor);
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        this.unbindIfClosed(document);
      })
    );
    this.ydoc.getMap("entries").observe(() => {
      if (this.paused) {
        return;
      }
      this.enqueueManifest();
    });
    this.ydoc.getMap("contents").observe((event) => {
      this.observeContents(event);
    });
  }

  async seedFromDisk(): Promise<number> {
    const seeds = await collectWorkspaceSeeds(this.root, this.exclusions);
    importLocalTree(this.ydoc, seeds, this.exclusions);
    await this.hydrateAll("host-seed");
    this.syncActiveEditor(vscode.window.activeTextEditor);
    return seeds.filter((seed) => seed.kind === "file" && !seed.omitted && !seed.binary)
      .length;
  }

  async materializeFromShared(options?: {
    preserveExistingDisk?: boolean;
  }): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (missingFileTexts(this.ydoc).length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const missing = missingFileTexts(this.ydoc);
    if (missing.length > 0) {
      trace({
        event: "hydrate-missing-texts",
        path: missing.join(",")
      });
    }
    if (this.backing === "virtual") {
      await this.hydrateVirtual();
    } else if (options?.preserveExistingDisk) {
      await this.hydratePreservingDisk();
    } else {
      await this.hydrateAll("joiner-materialize");
    }
    this.syncActiveEditor(vscode.window.activeTextEditor);
  }

  /**
   * Rebind an existing checkout after extension reload. Do not rewrite
   * files already on disk (those may contain unsaved-to-Yjs local edits).
   */
  private async hydratePreservingDisk(): Promise<void> {
    this.paused = true;
    this.applyingRemote = true;
    this.preserveExistingDisk = true;
    trace({ event: "hydrate-start:restore-disk" });
    try {
      const existing = await this.listExistingRelativePaths();
      const actions = planRestoredDiskHydration(
        this.ydoc,
        existing,
        this.unsyncedPaths
      );
      for (const action of actions) {
        await this.materializeAction(action, false);
      }
      this.remember(
        uniqueEntriesByPath(this.ydoc).filter((entry) => !this.isUnsynced(entry.path))
      );
      this.observeAllTexts();
      await this.bindOpenDocuments({ preserveLocal: true });
    } finally {
      this.paused = false;
      this.applyingRemote = false;
      trace({ event: "hydrate-end:restore-disk" });
    }
  }

  private async listExistingRelativePaths(): Promise<Set<string>> {
    const seeds = await collectWorkspaceSeeds(this.root, this.exclusions);
    const paths = new Set<string>();
    for (const seed of seeds) {
      paths.add(seed.path);
      const parts = seed.path.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        paths.add(parts.slice(0, i).join("/"));
      }
    }
    return paths;
  }

  /** Bind editors to Yjs without writing the joiner's local disk. */
  private async hydrateVirtual(): Promise<void> {
    this.paused = true;
    this.applyingRemote = true;
    trace({ event: "hydrate-start:virtual" });
    try {
      this.remember(uniqueEntriesByPath(this.ydoc));
      this.observeAllTexts();
      await this.bindOpenDocuments();
    } finally {
      this.paused = false;
      this.applyingRemote = false;
      trace({ event: "hydrate-end:virtual" });
    }
  }

  async flushPending(): Promise<void> {
    await DocumentBinding.flush();
    await this.persistChain;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    void this.flushPending();
    for (const [id, observer] of this.textObservers) {
      getFileText(this.ydoc, id)?.unobserve(observer);
    }
    this.textObservers.clear();
    for (const binding of this.bindings.values()) {
      binding.dispose();
    }
    this.bindings.clear();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  relativePath(uri: vscode.Uri): string | null {
    if (this.root.scheme === "codesync" || uri.scheme === "codesync") {
      if (uri.scheme !== "codesync" || this.root.scheme !== "codesync") {
        return null;
      }
      if (uri.authority !== this.root.authority) {
        return null;
      }
      const trimmed = uri.path.replace(/^\/+/, "").replace(/\/+$/, "");
      if (trimmed.length === 0) {
        return null;
      }
      return normalizeRelativePath(trimmed);
    }
    return relativeFromAbsolute(this.root.fsPath, uri.fsPath);
  }

  private uriFor(relative: string): vscode.Uri {
    return vscode.Uri.joinPath(this.root, ...relative.split("/"));
  }

  private remember(entries: ProjectEntry[]): void {
    this.known.clear();
    for (const entry of entries) {
      this.known.set(entry.id, entry);
    }
  }

  private enqueueManifest(): void {
    this.manifestChain = this.manifestChain
      .then(() => this.applyManifest())
      .catch((error) => {
        console.error("[codesync] manifest apply failed", error);
      });
  }

  private async hydrateAll(reason: string): Promise<void> {
    this.paused = true;
    this.applyingRemote = true;
    trace({ event: `hydrate-start:${reason}` });
    try {
      await this.applyActions(true);
      this.observeAllTexts();
      await this.bindOpenDocuments();
    } finally {
      this.paused = false;
      this.applyingRemote = false;
      trace({ event: `hydrate-end:${reason}` });
    }
  }

  private async applyManifest(): Promise<void> {
    if (this.disposed || this.paused) {
      return;
    }
    if (this.backing === "virtual") {
      this.remember(uniqueEntriesByPath(this.ydoc));
      this.observeAllTexts();
      return;
    }
    this.applyingRemote = true;
    try {
      await this.applyActions(false);
      this.observeAllTexts();
    } finally {
      this.applyingRemote = false;
    }
  }

  private async applyActions(initial: boolean): Promise<void> {
    const next = uniqueEntriesByPath(this.ydoc).filter(
      (entry) => !this.isUnsynced(entry.path)
    );
    const nextById = new Map(next.map((entry) => [entry.id, entry]));
    for (const [id, previous] of this.known) {
      if (nextById.has(id)) {
        continue;
      }
      await this.deleteUri(this.uriFor(previous.path));
    }

    const openPaths = new Set<string>();
    const localByPath = new Map<string, string>();
    for (const document of vscode.workspace.textDocuments) {
      const relative = this.relativePath(document.uri);
      if (!relative) {
        continue;
      }
      openPaths.add(relative);
      localByPath.set(relative, document.getText());
    }
    const actions = planProjectMaterialize(this.ydoc, openPaths, localByPath);

    for (const action of actions) {
      const entry = action.fileId ? nextById.get(action.fileId) : undefined;
      const previous = action.fileId ? this.known.get(action.fileId) : undefined;
      if (previous && entry && previous.path !== entry.path) {
        try {
          await vscode.workspace.fs.rename(this.uriFor(previous.path), this.uriFor(entry.path), {
            overwrite: false
          });
        } catch {
          // Fall through to materialize at the destination.
        }
        this.rebind(entry.id, this.uriFor(entry.path));
      }
      await this.materializeAction(action, initial);
    }

    this.remember(next);
  }

  private async materializeAction(
    action: ReturnType<typeof planProjectMaterialize>[number],
    initial: boolean
  ): Promise<void> {
    const uri = this.uriFor(action.path);
    const ytext = action.fileId ? getFileText(this.ydoc, action.fileId) : null;
    const shared = ytext?.toString() ?? "";
    const open = this.findOpenDocument(uri);

    if (initial) {
      trace({
        event: "hydrate-file",
        path: action.path,
        fileId: action.fileId,
        sharedLength: shared.length,
        localLength: open?.getText().length ?? action.localLength,
        action: open ? "apply-editor" : action.type
      });
    }

    if (action.type === "create-dir") {
      await vscode.workspace.fs.createDirectory(uri);
      return;
    }
    if (action.type === "skip") {
      return;
    }
    if (open) {
      await this.bindIfShared(open);
      return;
    }
    if (action.type === "write-disk" || action.type === "apply-editor") {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(shared));
    }
  }

  private async deleteUri(uri: vscode.Uri): Promise<void> {
    try {
      await vscode.workspace.fs.delete(uri, { recursive: true, useTrash: false });
    } catch {
      // Already gone.
    }
  }

  private observeAllTexts(): void {
    for (const entry of uniqueEntriesByPath(this.ydoc)) {
      if (entry.kind === "file" && !entry.binary && !entry.omitted) {
        this.observeText(entry.id);
      }
    }
  }

  private observeContents(event: Y.YMapEvent<unknown>): void {
    for (const [id, change] of event.changes.keys) {
      if (change.action === "delete") {
        const observer = this.textObservers.get(id);
        if (observer) {
          this.textObservers.delete(id);
        }
        this.bindings.get(id)?.dispose();
        this.bindings.delete(id);
      } else {
        this.observeText(id);
      }
    }
  }

  private observeText(fileId: string): void {
    if (this.textObservers.has(fileId)) {
      return;
    }
    const text = getFileText(this.ydoc, fileId);
    if (!text) {
      return;
    }
    const observer = (_event: Y.YTextEvent, transaction: Y.Transaction): void => {
      if (transaction.origin === LOCAL_ORIGIN || this.applyingRemote) {
        return;
      }
      const entry = uniqueEntriesByPath(this.ydoc).find((item) => item.id === fileId);
      if (
        !entry ||
        this.ignoreLocalFs() ||
        this.backing === "virtual" ||
        this.isUnsynced(entry.path)
      ) {
        return;
      }
      if (this.bindings.has(fileId)) {
        return;
      }
      const text = getFileText(this.ydoc, entry.id)?.toString() ?? "";
      void this.persistRemoteBytes(this.uriFor(entry.path), text);
    };
    text.observe(observer);
    this.textObservers.set(fileId, observer);
  }

  private findOpenDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
    const targetFs = uri.fsPath.replace(/\\/g, "/").toLowerCase();
    const targetUri = uri.toString();
    return vscode.workspace.textDocuments.find(
      (document) =>
        document.uri.toString() === targetUri ||
        document.uri.fsPath.replace(/\\/g, "/").toLowerCase() === targetFs
    );
  }

  private async bindOpenDocuments(options?: {
    preserveLocal?: boolean;
  }): Promise<void> {
    for (const document of vscode.workspace.textDocuments) {
      await this.bindIfShared(document, options);
    }
  }

  private async bindIfShared(
    document: vscode.TextDocument,
    options?: { preserveLocal?: boolean }
  ): Promise<void> {
    const relative = this.relativePath(document.uri);
    if (!relative) {
      return;
    }
    const entry = findEntryByPath(this.ydoc, relative);
    if (
      !entry ||
      entry.kind !== "file" ||
      entry.binary ||
      entry.omitted ||
      this.isUnsynced(relative)
    ) {
      return;
    }
    const ytext = getFileText(this.ydoc, entry.id);
    if (!ytext) {
      trace({
        event: "bind-missing-text",
        path: relative,
        fileId: entry.id,
        localLength: document.getText().length
      });
      return;
    }
    trace({
      event: "bind",
      path: relative,
      fileId: entry.id,
      sharedLength: ytext.length,
      localLength: document.getText().length
    });
    let binding = this.bindings.get(entry.id);
    if (!binding) {
      binding = new DocumentBinding(document.uri, this.ydoc, ytext, {
        fileId: entry.id,
        guard: this.editGuard,
        persist:
          this.backing === "disk"
            ? { persist: (uri, text) => this.persistRemoteBytes(uri, text) }
            : undefined
      });
      this.bindings.set(entry.id, binding);
    }
    await binding.afterInitialSync({
      role: this.role,
      preserveLocal: options?.preserveLocal || this.preserveExistingDisk
    });
  }

  private syncActiveEditor(editor: vscode.TextEditor | undefined): void {
    if (!editor) {
      this.presence.setActiveFile(undefined, undefined, null);
      return;
    }
    const relative = this.relativePath(editor.document.uri);
    const entry = relative ? findEntryByPath(this.ydoc, relative) : null;
    if (!entry || entry.kind !== "file") {
      this.presence.setActiveFile(undefined, undefined, null);
      return;
    }
    void this.bindIfShared(editor.document);
    this.presence.setActiveFile(
      editor.document.uri,
      getFileText(this.ydoc, entry.id) ?? undefined,
      entry.id
    );
  }

  private persistRemoteBytes(uri: vscode.Uri, text: string): Promise<void> {
    const relative = this.relativePath(uri);
    if (
      !relative ||
      this.isUnsynced(relative) ||
      this.backing !== "disk" ||
      uri.scheme !== "file"
    ) {
      return Promise.resolve();
    }
    const key = uri.toString();
    this.pendingByUri.set(key, { uri, text });
    this.persistChain = this.persistChain
      .then(() => this.flushOnePersist(key))
      .catch((error) => {
        console.error("[codesync] remote persist failed", error);
      });
    return this.persistChain;
  }

  private async flushOnePersist(key: string): Promise<void> {
    const pending = this.pendingByUri.get(key);
    if (!pending) {
      return;
    }
    this.pendingByUri.delete(key);
    await this.writeRemoteFile(pending.uri, pending.text);
  }

  private async writeRemoteFile(uri: vscode.Uri, text: string): Promise<void> {
    const open = this.findOpenDocument(uri);
    const plan = planRemoteTextPersist({
      backing: this.backing,
      scheme: uri.scheme,
      fileIsOpen: Boolean(open),
      originIsLocal: false
    });
    if (plan === "skip") {
      return;
    }
    this.applyingRemote = true;
    try {
      if (plan === "save-open" && open?.isDirty && open.getText() === text) {
        const saved = await open.save();
        if (saved) {
          return;
        }
      }
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
    } catch {
      try {
        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
      } catch (retryError) {
        void vscode.window.showWarningMessage(
          `CodeSync could not write ${uri.fsPath} after a remote edit. ${retryError instanceof Error ? retryError.message : String(retryError)}`
        );
      }
    } finally {
      this.applyingRemote = false;
    }
  }

  private ignoreLocalFs(): boolean {
    return (
      this.paused ||
      this.applyingRemote ||
      this.disposed ||
      this.backing === "virtual"
    );
  }

  private isUnsynced(relative: string): boolean {
    if (this.unsyncedPaths.has(relative)) {
      return true;
    }
    for (const held of this.unsyncedPaths) {
      if (isPathPrefix(held, relative) || isPathPrefix(relative, held)) {
        return true;
      }
    }
    return false;
  }

  private onCreated(files: readonly vscode.Uri[]): void {
    if (this.ignoreLocalFs()) {
      return;
    }
    for (const uri of files) {
      const relative = this.relativePath(uri);
      if (!relative || matchExclude(relative, this.exclusions) || this.isUnsynced(relative)) {
        continue;
      }
      void this.ingestUri(uri, relative);
    }
  }

  private readonly deleteSnapshots = new Map<
    string,
    { path: string; kind: "file" | "dir"; content?: string }[]
  >();

  /**
   * VS Code cannot cancel Explorer rename/delete. onWill* only delays the
   * operation (waitUntil) and lets us snapshot bytes. The actual block is:
   * skip local Yjs writes, ask the server, then restore disk if rejected.
   */
  private onWillRename(event: vscode.FileWillRenameEvent): void {
    event.waitUntil(
      Promise.resolve().then(() => {
        for (const file of event.files) {
          const from = this.relativePath(file.oldUri);
          if (!from) {
            continue;
          }
          this.deleteSnapshots.set(from, this.snapshotSubtree(from));
          const preview = this.fsAuthority?.previewFsOp("rename", from);
          if (preview && !preview.ok) {
            this.fsAuthority?.notifyFsBlocked(
              preview.reason ?? "That file is locked by another collaborator."
            );
          }
        }
      })
    );
  }

  private onWillDelete(event: vscode.FileWillDeleteEvent): void {
    event.waitUntil(
      Promise.resolve().then(() => {
        for (const uri of event.files) {
          const relative = this.relativePath(uri);
          if (!relative) {
            continue;
          }
          this.deleteSnapshots.set(relative, this.snapshotSubtree(relative));
          const preview = this.fsAuthority?.previewFsOp("delete", relative);
          if (preview && !preview.ok) {
            this.fsAuthority?.notifyFsBlocked(
              preview.reason ?? "That file is locked by another collaborator."
            );
          }
        }
      })
    );
  }

  private async onDeleted(files: readonly vscode.Uri[]): Promise<void> {
    if (this.ignoreLocalFs()) {
      return;
    }
    for (const uri of files) {
      const relative = this.relativePath(uri);
      if (!relative || this.isUnsynced(relative)) {
        continue;
      }
      if (this.fsAuthority?.isProtectionEnabled()) {
        const result = await this.fsAuthority.requestFsOp("delete", relative);
        if (!result.ok) {
          this.fsAuthority.notifyFsBlocked(
            result.reason ?? "That file is locked by another collaborator."
          );
          await this.restoreSubtree(relative);
          this.enqueueManifest();
          this.deleteSnapshots.delete(relative);
          continue;
        }
        this.deleteSnapshots.delete(relative);
        continue;
      }
      deleteEntry(this.ydoc, relative);
      this.deleteSnapshots.delete(relative);
    }
  }

  private async onRenamed(
    files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]
  ): Promise<void> {
    if (this.ignoreLocalFs()) {
      return;
    }
    for (const { oldUri, newUri } of files) {
      const from = this.relativePath(oldUri);
      const to = this.relativePath(newUri);
      if (!from || !to || this.isUnsynced(from) || this.isUnsynced(to)) {
        continue;
      }
      if (matchExclude(to, this.exclusions)) {
        if (this.fsAuthority?.isProtectionEnabled()) {
          const result = await this.fsAuthority.requestFsOp("delete", from);
          if (!result.ok) {
            this.fsAuthority.notifyFsBlocked(
              result.reason ?? "That file is locked by another collaborator."
            );
            await this.reconcileRejectedRename(from, to, newUri, oldUri);
          }
          this.deleteSnapshots.delete(from);
          continue;
        }
        deleteEntry(this.ydoc, from);
        continue;
      }
      if (this.fsAuthority?.isProtectionEnabled()) {
        const result = await this.fsAuthority.requestFsOp("rename", from, to);
        if (!result.ok) {
          this.fsAuthority.notifyFsBlocked(
            result.reason ?? "That file is locked by another collaborator."
          );
          await this.reconcileRejectedRename(from, to, newUri, oldUri);
          this.deleteSnapshots.delete(from);
          continue;
        }
        this.deleteSnapshots.delete(from);
        continue;
      }
      const renamed = renameEntry(this.ydoc, from, to);
      if (!renamed.ok) {
        if (renamed.reason === "occupied") {
          void vscode.window.showWarningMessage(
            `CodeSync could not rename ${from} to ${to} because that path is already shared.`
          );
        }
        await this.revertLocalRename(newUri, oldUri);
        continue;
      }
      this.afterLocalRename(from, to, newUri);
    }
  }

  private afterLocalRename(
    _from: string,
    _to: string,
    newUri: vscode.Uri
  ): void {
    const entry = findEntryByPath(this.ydoc, this.relativePath(newUri) ?? "");
    if (!entry) {
      return;
    }
    this.bindings.get(entry.id)?.dispose();
    this.bindings.delete(entry.id);
    const opened = vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === newUri.toString()
    );
    if (opened) {
      void this.bindIfShared(opened);
    }
    this.syncActiveEditor(vscode.window.activeTextEditor);
  }

  private snapshotSubtree(
    path: string
  ): { path: string; kind: "file" | "dir"; content?: string }[] {
    return entriesAffectedByFsPath(this.ydoc, path).map((entry) => ({
      path: entry.path,
      kind: entry.kind === "dir" ? "dir" : "file",
      content:
        entry.kind === "file" && !entry.binary && !entry.omitted
          ? getFileText(this.ydoc, entry.id)?.toString()
          : undefined
    }));
  }

  private async restoreSubtree(path: string): Promise<void> {
    const snapshot =
      this.deleteSnapshots.get(path) ?? this.snapshotSubtree(path);
    const ordered = [...snapshot].sort(
      (a, b) => a.path.split("/").length - b.path.split("/").length
    );
    this.applyingRemote = true;
    try {
      for (const item of ordered) {
        const uri = this.uriFor(item.path);
        if (item.kind === "dir") {
          await vscode.workspace.fs.createDirectory(uri);
          continue;
        }
        if (item.content === undefined) {
          continue;
        }
        const bytes = new TextEncoder().encode(item.content);
        await vscode.workspace.fs.writeFile(uri, bytes);
      }
    } catch (error) {
      void vscode.window.showWarningMessage(
        `CodeSync could not restore ${path} after a blocked delete. ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      this.applyingRemote = false;
    }
  }

  /**
   * After a blocked Explorer rename, restore disk to the authoritative
   * Yjs path. If another collaborator already won a concurrent rename,
   * do not recreate the stale source path — drop the unauthorized dest
   * and let the manifest materialize the winner.
   */
  private async reconcileRejectedRename(
    from: string,
    to: string,
    newUri: vscode.Uri,
    oldUri: vscode.Uri
  ): Promise<void> {
    const sourceStillShared = Boolean(findEntryByPath(this.ydoc, from));
    const destShared = Boolean(findEntryByPath(this.ydoc, to));
    if (sourceStillShared) {
      await this.revertLocalRename(newUri, oldUri);
    } else if (!destShared) {
      await this.deleteUri(newUri);
    }
    this.enqueueManifest();
  }

  /**
   * VS Code has already moved the file on disk before this event fires.
   * If the shared manifest rejects the rename, put the local path back
   * so this workspace cannot diverge from collaborators.
   */
  private async revertLocalRename(
    newUri: vscode.Uri,
    oldUri: vscode.Uri
  ): Promise<void> {
    this.applyingRemote = true;
    try {
      await vscode.workspace.fs.rename(newUri, oldUri, { overwrite: true });
    } catch (error) {
      void vscode.window.showWarningMessage(
        `CodeSync could not restore ${this.relativePath(oldUri) ?? oldUri.fsPath} after a rejected rename. ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      this.applyingRemote = false;
    }
  }

  private rebind(fileId: string, uri: vscode.Uri): void {
    const current = this.bindings.get(fileId);
    if (current) {
      current.dispose();
      this.bindings.delete(fileId);
    }
    const opened = vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === uri.toString()
    );
    if (opened) {
      void this.bindIfShared(opened);
    }
  }

  private unbindIfClosed(document: vscode.TextDocument): void {
    const relative = this.relativePath(document.uri);
    if (!relative) {
      return;
    }
    const stillOpen = vscode.workspace.textDocuments.some(
      (open) => open.uri.toString() === document.uri.toString()
    );
    if (stillOpen) {
      return;
    }
    const entry = findEntryByPath(this.ydoc, relative);
    if (!entry) {
      return;
    }
    this.bindings.get(entry.id)?.dispose();
    this.bindings.delete(entry.id);
  }

  private async ingestUri(uri: vscode.Uri, relative: string): Promise<void> {
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.type & vscode.FileType.SymbolicLink) {
        return;
      }
      if (stat.type & vscode.FileType.Directory) {
        upsertDir(this.ydoc, relative);
        return;
      }
      const raw = await vscode.workspace.fs.readFile(uri);
      if (raw.byteLength > MAX_FILE_BYTES || looksBinary(raw) || !isTextPath(relative)) {
        upsertFile(this.ydoc, relative, {
          binary: looksBinary(raw) || !isTextPath(relative),
          omitted: true
        });
        return;
      }
      upsertFile(this.ydoc, relative, {
        content: new TextDecoder().decode(raw),
        replace: false
      });
    } catch {
      // Ignore unreadable files.
    }
  }
}

export async function collectWorkspaceSeeds(
  root: vscode.Uri,
  exclusions: readonly string[] = DEFAULT_EXCLUSIONS
): Promise<LocalFileSeed[]> {
  return walk(root, "", exclusions);
}

export async function workspaceHasUserFiles(root: vscode.Uri): Promise<boolean> {
  try {
    const children = await vscode.workspace.fs.readDirectory(root);
    return children.some(
      ([name]) => name !== ".vscode" && name !== ".git" && name !== ".DS_Store"
    );
  } catch {
    return false;
  }
}

export function formatSharePreview(seeds: readonly LocalFileSeed[]): string {
  const files = seeds.filter((seed) => seed.kind === "file" && !seed.omitted);
  const omitted = seeds.filter((seed) => seed.omitted || seed.binary);
  const dirs = seeds.filter((seed) => seed.kind === "dir");
  const listed = files.slice(0, 20).map((seed) => seed.path);
  const extra = files.length > 20 ? `\n…and ${files.length - 20} more files` : "";
  return [
    `${files.length} text file(s), ${dirs.length} folder(s)`,
    omitted.length > 0
      ? `${omitted.length} binary/oversize file(s) listed but not merged`
      : "",
    listed.join("\n"),
    extra
  ]
    .filter(Boolean)
    .join("\n");
}

async function walk(
  dir: vscode.Uri,
  prefix: string,
  exclusions: readonly string[]
): Promise<LocalFileSeed[]> {
  const seeds: LocalFileSeed[] = [];
  let children: [string, vscode.FileType][];
  try {
    children = await vscode.workspace.fs.readDirectory(dir);
  } catch {
    return seeds;
  }
  for (const [name, type] of children) {
    if (name === ".vscode") {
      continue;
    }
    const relative = prefix ? `${prefix}/${name}` : name;
    if (matchExclude(relative, exclusions)) {
      continue;
    }
    if (type & vscode.FileType.SymbolicLink) {
      continue;
    }
    const child = vscode.Uri.joinPath(dir, name);
    if (type & vscode.FileType.Directory) {
      seeds.push({ path: relative, kind: "dir" });
      seeds.push(...(await walk(child, relative, exclusions)));
      continue;
    }
    if (!(type & vscode.FileType.File)) {
      continue;
    }
    const raw = await vscode.workspace.fs.readFile(child);
    if (raw.byteLength > MAX_FILE_BYTES) {
      seeds.push({ path: relative, kind: "file", omitted: true });
      continue;
    }
    if (looksBinary(raw) || !isTextPath(relative)) {
      seeds.push({ path: relative, kind: "file", binary: true, omitted: true });
      continue;
    }
    seeds.push({
      path: relative,
      kind: "file",
      content: new TextDecoder("utf8", { fatal: false }).decode(raw)
    });
  }
  return seeds;
}

function trace(details: Parameters<typeof formatHydrationTrace>[0]): void {
  console.log(formatHydrationTrace(details));
}
