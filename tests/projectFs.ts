import {
  findEntryById,
  getFileText,
  renameEntry,
  uniqueEntriesByPath
} from "@codesync/shared";
import type * as Y from "yjs";

/**
 * Mirrors ProjectWorkspace local-first rename and remote path apply
 * without the VS Code filesystem API.
 *
 * Local rename: disk moves first, then the shared manifest is updated.
 * If the manifest rejects the rename, the local tree is reverted so the
 * two replicas cannot keep different paths for the same file id.
 */
export class ProjectTree {
  readonly files = new Map<string, string>();
  readonly known = new Map<string, string>();

  constructor(readonly ydoc: Y.Doc) {
    this.pull();
  }

  /**
   * Explorer-style rename: disk moves first. If the server/manifest
   * rejects the op, revert disk and do not write Yjs.
   */
  exploreRename(
    from: string,
    to: string,
    authorized: boolean
  ): { ok: boolean; reverted: boolean } {
    const moved = this.moveLocal(from, to);
    if (!moved.ok) {
      return { ok: false, reverted: false };
    }
    if (!authorized) {
      this.restoreLocal(moved);
      return { ok: false, reverted: true };
    }
    const result = renameEntry(this.ydoc, from, to);
    if (!result.ok) {
      this.restoreLocal(moved);
      return { ok: false, reverted: true };
    }
    this.pull();
    return { ok: true, reverted: false };
  }

  localRename(
    from: string,
    to: string
  ): { ok: boolean; reason?: string; id?: string; reverted: boolean } {
    const content = this.files.get(from);
    if (content === undefined) {
      return { ok: false, reason: "missing", reverted: false };
    }
    const displaced = this.files.get(to);
    this.files.delete(from);
    this.files.set(to, content);
    const result = renameEntry(this.ydoc, from, to);
    if (!result.ok) {
      this.files.set(from, content);
      if (displaced === undefined) {
        this.files.delete(to);
      } else {
        this.files.set(to, displaced);
      }
      return { ok: false, reason: result.reason, reverted: true };
    }
    this.pull();
    return { ok: true, id: result.id, reverted: false };
  }

  private moveLocal(
    from: string,
    to: string
  ): { ok: boolean; from: string; to: string; content: string; displaced?: string } {
    const content = this.files.get(from);
    if (content === undefined) {
      return { ok: false, from, to, content: "" };
    }
    const displaced = this.files.get(to);
    this.files.delete(from);
    this.files.set(to, content);
    return { ok: true, from, to, content, displaced };
  }

  private restoreLocal(moved: {
    from: string;
    to: string;
    content: string;
    displaced?: string;
  }): void {
    this.files.set(moved.from, moved.content);
    if (moved.displaced === undefined) {
      this.files.delete(moved.to);
    } else {
      this.files.set(moved.to, moved.displaced);
    }
  }

  pull(): void {
    const next = uniqueEntriesByPath(this.ydoc).filter(
      (entry) => entry.kind === "file"
    );
    const nextById = new Map(next.map((entry) => [entry.id, entry]));

    for (const [id, previous] of [...this.known]) {
      const entry = nextById.get(id);
      if (!entry) {
        this.files.delete(previous);
        this.known.delete(id);
        continue;
      }
      if (entry.path !== previous) {
        const content =
          this.files.get(previous) ??
          this.files.get(entry.path) ??
          getFileText(this.ydoc, id)?.toString() ??
          "";
        this.files.delete(previous);
        this.files.set(entry.path, content);
      }
    }

    for (const entry of next) {
      if (!this.files.has(entry.path)) {
        this.files.set(
          entry.path,
          getFileText(this.ydoc, entry.id)?.toString() ?? ""
        );
      }
      this.known.set(entry.id, entry.path);
    }
  }

  pathOf(fileId: string): string | undefined {
    return findEntryById(this.ydoc, fileId)?.path;
  }
}
