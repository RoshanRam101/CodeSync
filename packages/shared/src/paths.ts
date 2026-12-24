export const MAX_RELATIVE_PATH_LENGTH = 512;

const WINDOWS_ABS = /^[A-Za-z]:[\\/]/;

/**
 * Normalize a workspace-relative POSIX path.
 * Returns null if the path is empty, absolute, or would escape the root.
 */
export function normalizeRelativePath(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  let path = value.replace(/\\/g, "/").trim();
  if (path.length === 0 || path.length > MAX_RELATIVE_PATH_LENGTH) {
    return null;
  }
  if (path.startsWith("/") || WINDOWS_ABS.test(path) || path.includes("\0")) {
    return null;
  }
  const parts: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      return null;
    }
    parts.push(segment);
  }
  if (parts.length === 0) {
    return null;
  }
  return parts.join("/");
}

/**
 * Workspace-relative POSIX path from two filesystem paths.
 * Uses a case-insensitive prefix check so macOS / Windows URIs that
 * differ only in drive-letter or path case still bind.
 */
export function relativeFromAbsolute(
  rootPath: string,
  targetPath: string
): string | null {
  const root = rootPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const target = targetPath.replace(/\\/g, "/");
  if (root.length === 0 || target.length === 0) {
    return null;
  }
  if (target === root || target.toLowerCase() === root.toLowerCase()) {
    return null;
  }
  const prefix = `${root}/`;
  const matches =
    target.startsWith(prefix) ||
    target.toLowerCase().startsWith(prefix.toLowerCase());
  if (!matches) {
    return null;
  }
  return normalizeRelativePath(target.slice(root.length + 1));
}

export function parentPath(relativePath: string): string | null {
  const normalized = normalizeRelativePath(relativePath);
  if (!normalized) {
    return null;
  }
  const index = normalized.lastIndexOf("/");
  if (index <= 0) {
    return null;
  }
  return normalized.slice(0, index);
}

export function joinRelative(base: string, child: string): string | null {
  const left = base === "" ? "" : normalizeRelativePath(base);
  const right = normalizeRelativePath(child);
  if (right == null) {
    return null;
  }
  if (!left) {
    return right;
  }
  return normalizeRelativePath(`${left}/${right}`);
}

export function isPathPrefix(parent: string, child: string): boolean {
  const from = normalizeRelativePath(parent);
  const to = normalizeRelativePath(child);
  if (!from || !to || from === to) {
    return false;
  }
  return to.startsWith(`${from}/`);
}

export function replacePathPrefix(
  path: string,
  from: string,
  to: string
): string | null {
  const current = normalizeRelativePath(path);
  const source = normalizeRelativePath(from);
  const dest = normalizeRelativePath(to);
  if (!current || !source || !dest) {
    return null;
  }
  if (current === source) {
    return dest;
  }
  if (!current.startsWith(`${source}/`)) {
    return null;
  }
  return normalizeRelativePath(dest + current.slice(source.length));
}

export function matchExclude(
  relativePath: string,
  patterns: readonly string[]
): boolean {
  const normalized = normalizeRelativePath(relativePath);
  if (!normalized) {
    return true;
  }
  const segments = normalized.split("/");
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) {
      continue;
    }
    if (pattern.startsWith("*.") && !pattern.includes("/", 2)) {
      const suffix = pattern.slice(1);
      if (normalized.endsWith(suffix) || segments[segments.length - 1]?.endsWith(suffix)) {
        return true;
      }
      continue;
    }
    if (pattern.endsWith("/**")) {
      const prefix = pattern.slice(0, -3);
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
        return true;
      }
      continue;
    }
    if (pattern.includes("*")) {
      const regex = globToRegExp(pattern);
      if (regex.test(normalized) || regex.test(segments[segments.length - 1] ?? "")) {
        return true;
      }
      continue;
    }
    if (segments.includes(pattern) || normalized === pattern) {
      return true;
    }
  }
  return false;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}
