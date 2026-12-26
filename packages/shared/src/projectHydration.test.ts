import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  findEntryByPath,
  getFileText,
  importLocalTree
} from "./project.js";
import {
  duplicateFileIdentities,
  fileIdentityIndex,
  formatHydrationTrace,
  missingFileTexts,
  planProjectMaterialize,
  planRemoteTextPersist,
  planRestoredDiskHydration,
  projectTextFiles
} from "./projectHydration.js";

const HOST = {
  "README.md": "# Host project\n",
  "package.json": "{\"name\":\"host-app\"}\n",
  "src/main.ts": "export const main = 'host';\n",
  "src/utils.ts": "export const utils = 'host';\n",
  "src/components/Button.tsx": "export const Button = () => 'host';\n"
};

describe("planProjectMaterialize", () => {
  it("writes closed files and applies open editors without mixing identities", () => {
    const ydoc = new Y.Doc();
    importLocalTree(
      ydoc,
      Object.entries(HOST).map(([path, content]) => ({
        path,
        kind: "file" as const,
        content
      }))
    );
    expect(missingFileTexts(ydoc)).toEqual([]);
    expect(duplicateFileIdentities(ydoc)).toEqual([]);

    const actions = planProjectMaterialize(
      ydoc,
      new Set(["src/main.ts"]),
      new Map([
        ["src/main.ts", "stale main"],
        ["src/utils.ts", "stale utils"],
        ["package.json", "stale package"]
      ])
    );

    const byPath = new Map(actions.map((action) => [action.path, action]));
    expect(byPath.get("src/main.ts")?.type).toBe("apply-editor");
    expect(byPath.get("src/utils.ts")?.type).toBe("write-disk");
    expect(byPath.get("package.json")?.type).toBe("write-disk");
    expect(byPath.get("src/components/Button.tsx")?.type).toBe("write-disk");
    expect(byPath.get("src")?.type).toBe("create-dir");

    const ids = actions
      .filter((action) => action.fileId && action.type !== "create-dir")
      .map((action) => action.fileId);
    expect(new Set(ids).size).toBe(ids.length);

    for (const action of actions) {
      if (action.type === "write-disk" || action.type === "apply-editor") {
        expect(action.fileId).toBe(findEntryByPath(ydoc, action.path)?.id);
        expect(action.sharedLength).toBe(
          getFileText(ydoc, action.fileId ?? "")?.length
        );
      }
    }
  });

  it("indexes path, file id, and shared length without logging contents", () => {
    const ydoc = new Y.Doc();
    importLocalTree(ydoc, [
      { path: "src/utils.ts", kind: "file", content: HOST["src/utils.ts"] }
    ]);
    const index = fileIdentityIndex(ydoc);
    expect(index).toHaveLength(1);
    expect(index[0]?.path).toBe("src/utils.ts");
    expect(index[0]?.id.startsWith("f-")).toBe(true);
    expect(index[0]?.length).toBe(HOST["src/utils.ts"]?.length);
    expect(projectTextFiles(ydoc).map((entry) => entry.path)).toEqual([
      "src/utils.ts"
    ]);
    expect(
      formatHydrationTrace({
        event: "hydrate",
        path: "src/utils.ts",
        fileId: index[0]?.id,
        sharedLength: index[0]?.length,
        localLength: 99,
        action: "write-disk"
      })
    ).toContain("path=src/utils.ts");
    expect(
      formatHydrationTrace({
        event: "hydrate",
        path: "src/utils.ts",
        fileId: index[0]?.id,
        sharedLength: index[0]?.length,
        localLength: 99,
        action: "write-disk"
      })
    ).not.toContain("host");
  });
});

describe("planRemoteTextPersist", () => {
  it("saves open checkout files and writes closed ones", () => {
    expect(
      planRemoteTextPersist({
        backing: "disk",
        scheme: "file",
        fileIsOpen: true,
        originIsLocal: false
      })
    ).toBe("save-open");
    expect(
      planRemoteTextPersist({
        backing: "disk",
        scheme: "file",
        fileIsOpen: false,
        originIsLocal: false
      })
    ).toBe("write-disk");
  });

  it("does not persist local typing, virtual files, or non-file URIs", () => {
    expect(
      planRemoteTextPersist({
        backing: "disk",
        scheme: "file",
        fileIsOpen: true,
        originIsLocal: true
      })
    ).toBe("skip");
    expect(
      planRemoteTextPersist({
        backing: "virtual",
        scheme: "codesync",
        fileIsOpen: true,
        originIsLocal: false
      })
    ).toBe("skip");
    expect(
      planRemoteTextPersist({
        backing: "disk",
        scheme: "codesync",
        fileIsOpen: false,
        originIsLocal: false
      })
    ).toBe("skip");
  });
});

describe("planRestoredDiskHydration", () => {
  it("does not rewrite files that already exist on the checkout", () => {
    const doc = new Y.Doc();
    importLocalTree(doc, [
      { path: "src", kind: "dir" },
      { path: "src/main.ts", kind: "file", content: "website main" },
      { path: "src/new.ts", kind: "file", content: "created after join" },
      { path: "README.md", kind: "file", content: "# Website" }
    ]);
    const actions = planRestoredDiskHydration(
      doc,
      new Set(["src", "src/main.ts", "README.md"])
    );
    expect(actions.find((item) => item.path === "src/main.ts")?.type).toBe("skip");
    expect(actions.find((item) => item.path === "README.md")?.type).toBe("skip");
    expect(actions.find((item) => item.path === "src")?.type).toBe("skip");
    expect(actions.find((item) => item.path === "src/new.ts")?.type).toBe(
      "write-disk"
    );
  });

  it("skips keep-local unsynced paths during restore", () => {
    const doc = new Y.Doc();
    importLocalTree(doc, [
      { path: "src/main.ts", kind: "file", content: "shared" }
    ]);
    const actions = planRestoredDiskHydration(
      doc,
      new Set(),
      new Set(["src/main.ts"])
    );
    expect(actions.find((item) => item.path === "src/main.ts")?.type).toBe("skip");
  });
});
