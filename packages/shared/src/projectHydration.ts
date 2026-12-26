import {
  getFileText,
  uniqueEntriesByPath,
  type ProjectEntry
} from "./project.js";
import type * as Y from "yjs";

export type HydrationActionType = "write-disk" | "apply-editor" | "create-dir" | "skip";
export type RemotePersistPlan = "skip" | "write-disk" | "save-open";

export interface HydrationAction {
  type: HydrationActionType;
  path: string;
  fileId: string | null;
  sharedLength: number;
  localLength: number;
}

export interface HydrationTrace {
  event: string;
  path?: string;
  fileId?: string | null;
  sharedLength?: number;
  localLength?: number;
  action?: HydrationActionType;
}

export function projectTextFiles(ydoc: Y.Doc): ProjectEntry[] {
  return uniqueEntriesByPath(ydoc).filter(
    (entry) => entry.kind === "file" && !entry.binary && !entry.omitted
  );
}

export function missingFileTexts(ydoc: Y.Doc): string[] {
  return projectTextFiles(ydoc)
    .filter((entry) => getFileText(ydoc, entry.id) === null)
    .map((entry) => entry.path);
}

export function fileIdentityIndex(
  ydoc: Y.Doc
): { id: string; path: string; length: number }[] {
  return projectTextFiles(ydoc).map((entry) => ({
    id: entry.id,
    path: entry.path,
    length: getFileText(ydoc, entry.id)?.length ?? -1
  }));
}

export function duplicateFileIdentities(ydoc: Y.Doc): string[] {
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const duplicates: string[] = [];
  for (const entry of projectTextFiles(ydoc)) {
    if (seenIds.has(entry.id)) {
      duplicates.push(entry.id);
    }
    if (seenPaths.has(entry.path)) {
      duplicates.push(entry.path);
    }
    seenIds.add(entry.id);
    seenPaths.add(entry.path);
  }
  return duplicates;
}

/**
 * One action per shared path. Open buffers use apply-editor; everything
 * else is written to disk. Callers must run these sequentially — concurrent
 * VS Code WorkspaceEdits can apply text to the wrong document.
 */
export function planProjectMaterialize(
  ydoc: Y.Doc,
  openPaths: ReadonlySet<string>,
  localByPath: ReadonlyMap<string, string> = new Map()
): HydrationAction[] {
  const actions: HydrationAction[] = [];
  const ordered = [...uniqueEntriesByPath(ydoc)].sort(
    (a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path)
  );
  for (const entry of ordered) {
    if (entry.kind === "dir") {
      actions.push({
        type: "create-dir",
        path: entry.path,
        fileId: entry.id,
        sharedLength: 0,
        localLength: 0
      });
      continue;
    }
    if (entry.binary || entry.omitted) {
      actions.push({
        type: "skip",
        path: entry.path,
        fileId: entry.id,
        sharedLength: 0,
        localLength: localByPath.get(entry.path)?.length ?? 0
      });
      continue;
    }
    const shared = getFileText(ydoc, entry.id)?.toString() ?? "";
    const local = localByPath.get(entry.path) ?? "";
    actions.push({
      type: openPaths.has(entry.path) ? "apply-editor" : "write-disk",
      path: entry.path,
      fileId: entry.id,
      sharedLength: shared.length,
      localLength: local.length
    });
  }
  return actions;
}

/**
 * After a multi-root reload, bind the existing checkout without rewriting
 * files that are already on disk. Missing shared paths are created.
 */
export function planRestoredDiskHydration(
  ydoc: Y.Doc,
  existingPaths: ReadonlySet<string>,
  unsyncedPaths: ReadonlySet<string> = new Set()
): HydrationAction[] {
  const actions: HydrationAction[] = [];
  const ordered = [...uniqueEntriesByPath(ydoc)].sort(
    (a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path)
  );
  for (const entry of ordered) {
    if (unsyncedPaths.has(entry.path)) {
      actions.push({
        type: "skip",
        path: entry.path,
        fileId: entry.id,
        sharedLength: 0,
        localLength: 0
      });
      continue;
    }
    if (entry.kind === "dir") {
      actions.push({
        type: existingPaths.has(entry.path) ? "skip" : "create-dir",
        path: entry.path,
        fileId: entry.id,
        sharedLength: 0,
        localLength: 0
      });
      continue;
    }
    if (entry.binary || entry.omitted) {
      actions.push({
        type: "skip",
        path: entry.path,
        fileId: entry.id,
        sharedLength: 0,
        localLength: 0
      });
      continue;
    }
    const shared = getFileText(ydoc, entry.id)?.toString() ?? "";
    actions.push({
      type: existingPaths.has(entry.path) ? "skip" : "write-disk",
      path: entry.path,
      fileId: entry.id,
      sharedLength: shared.length,
      localLength: 0
    });
  }
  return actions;
}

/**
 * Disk-backed sessions (host, local checkout, existing-folder sync) must
 * persist accepted remote Yjs text to the real file, even if the editor
 * tab is open. Virtual workspaces and local-origin typing do not write.
 */
export function planRemoteTextPersist(options: {
  backing: "disk" | "virtual";
  scheme: string;
  fileIsOpen: boolean;
  originIsLocal: boolean;
}): RemotePersistPlan {
  if (options.originIsLocal || options.backing !== "disk" || options.scheme !== "file") {
    return "skip";
  }
  return options.fileIsOpen ? "save-open" : "write-disk";
}

export function formatHydrationTrace(trace: HydrationTrace): string {
  const parts = [`[codesync] ${trace.event}`];
  if (trace.path) {
    parts.push(`path=${trace.path}`);
  }
  if (trace.fileId !== undefined) {
    parts.push(`id=${trace.fileId ?? "none"}`);
  }
  if (trace.sharedLength !== undefined) {
    parts.push(`sharedLen=${trace.sharedLength}`);
  }
  if (trace.localLength !== undefined) {
    parts.push(`localLen=${trace.localLength}`);
  }
  if (trace.action) {
    parts.push(`action=${trace.action}`);
  }
  return parts.join(" ");
}
