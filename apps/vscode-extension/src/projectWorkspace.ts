import {
  DEFAULT_EXCLUSIONS,
  LOCAL_ORIGIN,
  MAX_FILE_BYTES,
  deleteEntry,
  findEntryByPath,
  getFileText,
  importLocalTree,
  isTextPath,
  looksBinary,
  matchExclude,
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
import { DocumentBinding } from "./documentBinding.js";
import { PresenceController } from "./presence.js";

export class ProjectWorkspace implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly bindings = new Map<string, DocumentBinding>();
  private readonly known = new Map<string, ProjectEntry>();
  private applyingRemote = false;
  private applyGeneration = 0;
  private disposed = false;
  private textObservers = new Map<string, (event: Y.YTextEvent, tx: Y.Transaction) => void>();

  constructor(
    readonly root: vscode.Uri,
    readonly ydoc: Y.Doc,
    private readonly presence: PresenceController,
    private readonly exclusions: readonly string[] = DEFAULT_EXCLUSIONS,
    private readonly role: "host" | "joiner" = "joiner"
  ) {
    this.disposables.push(
      vscode.workspace.onDidCreateFiles((event) => {
        void this.onCreated(event.files);
      }),
      vscode.workspace.onDidDeleteFiles((event) => {
        this.onDeleted(event.files);
      }),
      vscode.workspace.onDidRenameFiles((event) => {
        this.onRenamed(event.files);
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
      void this.applyManifest();
    });
    this.ydoc.getMap("contents").observe((event) => {
      this.observeContents(event);
    });
  }

  async seedFromDisk(): Promise<number> {
    const seeds = await collectWorkspaceSeeds(this.root, this.exclusions);
    importLocalTree(this.ydoc, seeds, this.exclusions);
    this.remember(uniqueEntriesByPath(this.ydoc));
    this.observeAllTexts();
    await this.bindOpenDocuments();
    this.syncActiveEditor(vscode.window.activeTextEditor);
    return seeds.filter((seed) => seed.kind === "file" && !seed.omitted && !seed.binary)
      .length;
  }

  async materializeFromShared(): Promise<void> {
    this.observeAllTexts();
    await this.applyManifest();
    await this.bindOpenDocuments();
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

  private async applyManifest(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const next = uniqueEntriesByPath(this.ydoc);
    const nextById = new Map(next.map((entry) => [entry.id, entry]));
    const generation = ++this.applyGeneration;
    this.applyingRemote = true;
    try {
      for (const [id, previous] of this.known) {
        if (nextById.has(id)) {
          continue;
        }
        await this.deleteUri(this.uriFor(previous.path));
      }
      const ordered = [...next].sort(
        (a, b) => a.path.split("/").length - b.path.split("/").length
      );
      for (const entry of ordered) {
        const previous = this.known.get(entry.id);
        const dest = this.uriFor(entry.path);
        if (previous && previous.path !== entry.path) {
          try {
            await vscode.workspace.fs.rename(this.uriFor(previous.path), dest, {
              overwrite: false
            });
          } catch {
            await this.writeEntry(entry);
          }
        } else {
          await this.writeEntry(entry);
        }
        if (previous && previous.path !== entry.path) {
          this.rebind(entry.id, dest);
        }
      }
      this.observeAllTexts();
      await this.bindOpenDocuments();
    } finally {
      this.remember(next);
      setTimeout(() => {
        if (this.applyGeneration === generation) {
          this.applyingRemote = false;
        }
      }, 250);
    }
  }

  private async writeEntry(entry: ProjectEntry): Promise<void> {
    const uri = this.uriFor(entry.path);
    if (entry.kind === "dir") {
      await vscode.workspace.fs.createDirectory(uri);
      return;
    }
    if (entry.binary || entry.omitted) {
      return;
    }
    const ytext = getFileText(this.ydoc, entry.id);
    const text = ytext?.toString() ?? "";
    const open = this.findOpenDocument(uri);
    if (open) {
      await this.bindIfShared(open);
      return;
    }
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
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
      if (!entry || this.bindings.has(fileId)) {
        return;
      }
      void this.writeEntry(entry);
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
    await Promise.all(
      vscode.workspace.textDocuments.map((document) => this.bindIfShared(document))
    );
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
      return;
    }
    let binding = this.bindings.get(entry.id);
    if (!binding) {
      binding = new DocumentBinding(document.uri, this.ydoc, ytext);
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

  private onCreated(files: readonly vscode.Uri[]): void {
    if (this.applyingRemote) {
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
    if (this.applyingRemote) {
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

  private onRenamed(
    files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]
  ): void {
    if (this.applyingRemote) {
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
      if (!result.ok && result.reason === "occupied") {
        void vscode.window.showWarningMessage(
          `CodeSync could not rename ${from} to ${to} because that path is already shared.`
        );
        continue;
      }
      if (result.ok && result.id) {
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
        content: new TextDecoder().decode(raw)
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
