import {
  DEFAULT_EXCLUSIONS,
  LOCAL_ORIGIN,
  MAX_FILE_BYTES,
  deleteEntry,
  findEntryByPath,
  formatHydrationTrace,
  getFileText,
  importLocalTree,
  isTextPath,
  looksBinary,
  matchExclude,
  missingFileTexts,
  planProjectMaterialize,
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
import { PresenceController } from "./presence.js";

export class ProjectWorkspace implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly bindings = new Map<string, DocumentBinding>();
  private readonly known = new Map<string, ProjectEntry>();
  private applyingRemote = false;
  /** Ignore FS and manifest side effects until the first full hydrate finishes. */
  private paused = true;
  private disposed = false;
  private manifestChain: Promise<void> = Promise.resolve();
  private textObservers = new Map<string, (event: Y.YTextEvent, tx: Y.Transaction) => void>();

  constructor(
    readonly root: vscode.Uri,
    readonly ydoc: Y.Doc,
    private readonly presence: PresenceController,
    private readonly exclusions: readonly string[] = DEFAULT_EXCLUSIONS,
    private readonly role: "host" | "joiner" = "joiner",
    private readonly editGuard?: EditGuard
  ) {
    this.disposables.push(
      vscode.workspace.onDidCreateFiles((event) => {
        void this.onCreated(event.files);
      }),
      vscode.workspace.onDidDeleteFiles((event) => {
        this.onDeleted(event.files);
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

  async materializeFromShared(): Promise<void> {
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
    await this.hydrateAll("joiner-materialize");
    this.syncActiveEditor(vscode.window.activeTextEditor);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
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
    this.applyingRemote = true;
    try {
      await this.applyActions(false);
      this.observeAllTexts();
    } finally {
      this.applyingRemote = false;
    }
  }

  private async applyActions(initial: boolean): Promise<void> {
    const next = uniqueEntriesByPath(this.ydoc);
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
      if (!entry || this.bindings.has(fileId) || this.ignoreLocalFs()) {
        return;
      }
      void this.materializeAction(
        {
          type: "write-disk",
          path: entry.path,
          fileId: entry.id,
          sharedLength: getFileText(this.ydoc, entry.id)?.length ?? 0,
          localLength: 0
        },
        false
      );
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

  private async bindOpenDocuments(): Promise<void> {
    for (const document of vscode.workspace.textDocuments) {
      await this.bindIfShared(document);
    }
  }

  private async bindIfShared(document: vscode.TextDocument): Promise<void> {
    const relative = this.relativePath(document.uri);
    if (!relative) {
      return;
    }
    const entry = findEntryByPath(this.ydoc, relative);
    if (!entry || entry.kind !== "file" || entry.binary || entry.omitted) {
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
        guard: this.editGuard
      });
      this.bindings.set(entry.id, binding);
    }
    await binding.afterInitialSync({ role: this.role });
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

  private ignoreLocalFs(): boolean {
    return this.paused || this.applyingRemote || this.disposed;
  }

  private onCreated(files: readonly vscode.Uri[]): void {
    if (this.ignoreLocalFs()) {
      return;
    }
    for (const uri of files) {
      const relative = this.relativePath(uri);
      if (!relative || matchExclude(relative, this.exclusions)) {
        continue;
      }
      void this.ingestUri(uri, relative);
    }
  }

  private onDeleted(files: readonly vscode.Uri[]): void {
    if (this.ignoreLocalFs()) {
      return;
    }
    for (const uri of files) {
      const relative = this.relativePath(uri);
      if (!relative) {
        continue;
      }
      deleteEntry(this.ydoc, relative);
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
      if (!from || !to) {
        continue;
      }
      if (matchExclude(to, this.exclusions)) {
        deleteEntry(this.ydoc, from);
        continue;
      }
      const result = renameEntry(this.ydoc, from, to);
      if (!result.ok) {
        if (result.reason === "occupied") {
          void vscode.window.showWarningMessage(
            `CodeSync could not rename ${from} to ${to} because that path is already shared.`
          );
        }
        await this.revertLocalRename(newUri, oldUri);
        continue;
      }
      if (result.id) {
        this.bindings.get(result.id)?.dispose();
        this.bindings.delete(result.id);
        const opened = vscode.workspace.textDocuments.find(
          (document) => document.uri.toString() === newUri.toString()
        );
        if (opened) {
          void this.bindIfShared(opened);
        }
        this.syncActiveEditor(vscode.window.activeTextEditor);
      }
    }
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
