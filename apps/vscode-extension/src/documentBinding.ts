import {
  applyContentChangesToYText,
  FILE_SESSION_LOCK_ID,
  isLocalOrigin,
  planInitialSync,
  planProjectHydration,
  planRemoteTextPersist,
  yTextDeltaToReplaces,
  type ContentChange,
  type InitialSyncPlan,
  type YTextDelta
} from "@codesync/shared";
import * as vscode from "vscode";
import * as Y from "yjs";

export interface EditGuard {
  allowLocalEdit(fileId: string, changes: ContentChange[]): boolean;
}

export interface RemotePersist {
  persist(uri: vscode.Uri, text: string): Promise<void>;
}

/**
 * Two-way binding between a VS Code text document and a Y.Text.
 *
 * Loop prevention:
 * 1. Local VS Code edits are applied to Yjs with LOCAL_ORIGIN.
 * 2. Y.Text observers ignore LOCAL_ORIGIN transactions.
 * 3. Remote Yjs deltas are applied with applyingRemote=true so the
 *    resulting onDidChangeTextDocument events are not written back.
 * 4. If the editor and Y.Text already contain the same string, the
 *    VS Code -> Yjs path is skipped as a final feedback guard.
 */
export class DocumentBinding implements vscode.Disposable {
  private static editChain: Promise<void> = Promise.resolve();
  private readonly disposables: vscode.Disposable[] = [];
  private applyingRemote = false;
  private disposed = false;
  private synced = false;
  readonly fileId: string;
  private readonly guard: EditGuard | undefined;
  private readonly persist: RemotePersist | undefined;

  constructor(
    private readonly uri: vscode.Uri,
    private readonly ydoc: Y.Doc,
    private readonly ytext: Y.Text,
    options?: { fileId?: string; guard?: EditGuard; persist?: RemotePersist }
  ) {
    this.fileId = options?.fileId ?? FILE_SESSION_LOCK_ID;
    this.guard = options?.guard;
    this.persist = options?.persist;
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        this.onEditorChange(event);
      })
    );
    this.ytext.observe(this.onYjsChange);
  }

  /**
   * After the Yjs WebSocket handshake finishes, either seed the empty
   * shared document or replace the local buffer with authoritative state.
   *
   * Rejoin with a stale file uses this policy: persisted shared Yjs
   * state wins. Genuine unsynchronized Yjs edits are a different case —
   * they live on the local Y.Doc while the session stays open, including
   * while the WebSocket is down, and merge through CRDT sync on reconnect.
   */
  markSynced(): void {
    this.synced = true;
  }

  async afterInitialSync(options?: {
    allowSeed?: boolean;
    role?: "host" | "joiner";
    preserveLocal?: boolean;
  }): Promise<void> {
    if (this.disposed) {
      return;
    }

    const document = this.currentDocument();
    if (!document) {
      return;
    }

    const shared = this.ytext.toString();
    const local = document.getText();
    const plan = this.planHydration(shared, local, options);
    this.synced = true;

    if (plan === "seed") {
      applyContentChangesToYText(this.ytext, this.ydoc, [
        { rangeOffset: 0, rangeLength: 0, text: local }
      ]);
    } else if (plan === "apply-shared" && !options?.preserveLocal) {
      await this.replaceDocument(document, this.ytext.toString());
    }
  }

  private planHydration(
    shared: string,
    local: string,
    options?: { allowSeed?: boolean; role?: "host" | "joiner" }
  ): InitialSyncPlan {
    if (options?.role) {
      return planProjectHydration(shared, local, options.role);
    }
    if (options?.allowSeed === false) {
      return planProjectHydration(shared, local, "joiner");
    }
    return planInitialSync(shared, local);
  }

  static flush(): Promise<void> {
    return DocumentBinding.editChain;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.ytext.unobserve(this.onYjsChange);
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private currentDocument(): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === this.uri.toString()
    );
  }

  private onEditorChange(event: vscode.TextDocumentChangeEvent): void {
    if (this.disposed || !this.synced) {
      return;
    }
    if (event.document.uri.toString() !== this.uri.toString()) {
      return;
    }
    if (this.applyingRemote) {
      return;
    }
    if (event.contentChanges.length === 0) {
      return;
    }
    if (event.document.getText() === this.ytext.toString()) {
      return;
    }

    const changes = event.contentChanges.map((change) => ({
      rangeOffset: change.rangeOffset,
      rangeLength: change.rangeLength,
      text: change.text
    }));
    if (this.guard && !this.guard.allowLocalEdit(this.fileId, changes)) {
      void this.replaceDocument(event.document, this.ytext.toString());
      return;
    }

    applyContentChangesToYText(this.ytext, this.ydoc, changes);
  }

  private onYjsChange = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
    if (this.disposed || !this.synced) {
      return;
    }
    if (isLocalOrigin(transaction.origin)) {
      return;
    }

    const document = this.currentDocument();
    if (!document) {
      return;
    }

    const replaces = yTextDeltaToReplaces(event.delta as YTextDelta);
    if (replaces.length === 0) {
      return;
    }

    void this.applyRemoteReplaces(document, replaces);
  };

  private async applyRemoteReplaces(
    document: vscode.TextDocument,
    replaces: { offset: number; length: number; text: string }[]
  ): Promise<void> {
    const ordered = [...replaces].sort((a, b) => b.offset - a.offset);
    const edit = new vscode.WorkspaceEdit();
    for (const replace of ordered) {
      const start = document.positionAt(replace.offset);
      const end = document.positionAt(replace.offset + replace.length);
      edit.replace(document.uri, new vscode.Range(start, end), replace.text);
    }
    await this.applyEdit(edit);
  }

  private async replaceDocument(
    document: vscode.TextDocument,
    text: string
  ): Promise<void> {
    const fullRange = new vscode.Range(
      document.positionAt(0),
      document.positionAt(document.getText().length)
    );
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, fullRange, text);
    await this.applyEdit(edit);
  }

  private async applyEdit(edit: vscode.WorkspaceEdit): Promise<void> {
    const run = async (): Promise<void> => {
      this.applyingRemote = true;
      try {
        const applied = await vscode.workspace.applyEdit(edit);
        if (!applied) {
          console.warn("[codesync] WorkspaceEdit was not applied");
          return;
        }
        const document = this.currentDocument();
        if (document && this.persist) {
          await this.persist.persist(document.uri, document.getText());
        } else if (document && document.uri.scheme === "file") {
          await persistFileDocument(document);
        }
      } finally {
        this.applyingRemote = false;
      }
    };
    const pending = DocumentBinding.editChain.then(run, run);
    DocumentBinding.editChain = pending.then(
      () => undefined,
      () => undefined
    );
    await pending;
  }
}

async function persistFileDocument(document: vscode.TextDocument): Promise<void> {
  const plan = planRemoteTextPersist({
    backing: "disk",
    scheme: document.uri.scheme,
    fileIsOpen: true,
    originIsLocal: false
  });
  if (plan === "skip") {
    return;
  }
  try {
    if (plan === "save-open" && document.isDirty) {
      const saved = await document.save();
      if (saved) {
        return;
      }
    }
    await vscode.workspace.fs.writeFile(
      document.uri,
      new TextEncoder().encode(document.getText())
    );
  } catch {
    try {
      await vscode.workspace.fs.writeFile(
        document.uri,
        new TextEncoder().encode(document.getText())
      );
    } catch (error) {
      void vscode.window.showWarningMessage(
        `CodeSync could not write ${document.uri.fsPath} after a remote edit. ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
