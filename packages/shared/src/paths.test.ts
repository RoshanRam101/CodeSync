import { describe, expect, it } from "vitest";
import {
  isPathPrefix,
  matchExclude,
  normalizeRelativePath,
  parentPath,
  relativeFromAbsolute,
  replacePathPrefix
} from "./paths.js";

describe("normalizeRelativePath", () => {
  it("accepts posix relative paths", () => {
    expect(normalizeRelativePath("src/main.ts")).toBe("src/main.ts");
    expect(normalizeRelativePath("./src/./utils.ts")).toBe("src/utils.ts");
  });

  it("rejects traversal and absolute paths", () => {
    expect(normalizeRelativePath("../secret")).toBeNull();
    expect(normalizeRelativePath("src/../../etc/passwd")).toBeNull();
    expect(normalizeRelativePath("/etc/passwd")).toBeNull();
    expect(normalizeRelativePath("C:\\Windows\\system.ini")).toBeNull();
    expect(normalizeRelativePath("")).toBeNull();
    expect(normalizeRelativePath("src/\0hidden.ts")).toBeNull();
  });
});

describe("path helpers", () => {
  it("computes parents and prefixes", () => {
    expect(parentPath("src/components/Button.tsx")).toBe("src/components");
    expect(parentPath("README.md")).toBeNull();
    expect(isPathPrefix("src", "src/main.ts")).toBe(true);
    expect(isPathPrefix("src", "src")).toBe(false);
    expect(replacePathPrefix("src/main.ts", "src", "lib")).toBe("lib/main.ts");
    expect(
      relativeFromAbsolute(
        "/Users/me/fixtures/workspace-b",
        "/Users/me/fixtures/workspace-b/src/main.ts"
      )
    ).toBe("src/main.ts");
    expect(
      relativeFromAbsolute(
        "/Users/me/fixtures/workspace-b",
        "/users/me/fixtures/workspace-b/src/main.ts"
      )
    ).toBe("src/main.ts");
  });

  it("matches exclusion patterns", () => {
    expect(matchExclude("node_modules/yjs/index.js", ["node_modules"])).toBe(true);
    expect(matchExclude("src/.env", [".env"])).toBe(true);
    expect(matchExclude(".env.local", [".env.*"])).toBe(true);
    expect(matchExclude("app.vsix", ["*.vsix"])).toBe(true);
    expect(matchExclude("src/main.ts", ["node_modules", ".git"])).toBe(false);
  });
});
