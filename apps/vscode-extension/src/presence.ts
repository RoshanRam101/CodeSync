import {
  AWARENESS_THROTTLE_MS,
  colorWithAlpha,
  encodeCursor,
  listCollaborators,
  pickCollaboratorColor,
  publishLocalAwareness,
  sanitizeDisplayName,
  type CollaboratorAwareness,
  type EncodedCursor
} from "@codesync/shared";
import * as vscode from "vscode";
import type * as Y from "yjs";

export interface AwarenessHandle {
  readonly clientID: number;
  getStates(): Map<number, unknown>;
  setLocalState(state: Record<string, unknown> | null): void;
  setLocalStateField(field: string, value: unknown): void;
  on(
    event: "change",
    listener: (
      changes: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown
    ) => void
  ): void;
  off(
    event: "change",
    listener: (
      changes: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown
    ) => void
  ): void;
}

export type PresenceConnection = "connected" | "reconnecting" | "offline";

interface ClientDecorations {
  selection: vscode.TextEditorDecorationType;
  caret: vscode.TextEditorDecorationType;
}

/**
 * Publishes local caret/selection through Yjs awareness and renders
 * remote collaborators with VS Code decorations. Labels are decorations,
 * never inserted into the file.
 */
export class PresenceController implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly types = new Map<number, ClientDecorations>();
  private disposed = false;
  private displayName: string;
  private color: string;
  private connection: PresenceConnection = "offline";
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private renderTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingCursor: EncodedCursor | null | undefined;
  private lastCursor: EncodedCursor | null = null;

  private uri: vscode.Uri | undefined;
  private ytext: Y.Text | undefined;
  private activeFileId: string | null = null;

  constructor(
    uri: vscode.Uri | undefined,
    private readonly ydoc: Y.Doc,
    ytext: Y.Text | undefined,
    private readonly awareness: AwarenessHandle,
    displayName: string,
    private readonly onChange: (collaborators: CollaboratorAwareness[]) => void
  ) {
    this.uri = uri;
    this.ytext = ytext;
    this.displayName = sanitizeDisplayName(displayName) ?? "Developer";
    this.color = pickCollaboratorColor(
      this.displayName,
      awareness.clientID,
      listCollaborators(awareness.getStates(), ydoc, {
        excludeClientId: awareness.clientID
      }).map((item) => item.user.color)
    );
    this.publishLocal();
    this.publishCurrentSelection();

    this.awareness.on("change", this.onAwarenessChange);
    this.disposables.push(
      vscode.window.onDidChangeTextEditorSelection((event) => {
        this.onSelection(event);
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => {
        this.scheduleRender();
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (this.uri && event.document.uri.toString() === this.uri.toString()) {
          this.scheduleRender();
        }
      })
    );
  }

  setConnection(connection: PresenceConnection): void {
    this.connection = connection;
    if (connection === "connected") {
      // Never setLocalState(null) here: y-protocols setLocalStateField is a
      // no-op afterward, so remotes would never see this client again.
      this.ensureUniqueColor();
      this.publishLocal();
      this.publishCurrentSelection(true);
    }
    this.scheduleRender();
    this.emit();
  }

  setDisplayName(name: string): void {
    const sanitized = sanitizeDisplayName(name);
    if (!sanitized || sanitized === this.displayName) {
      return;
    }
    this.displayName = sanitized;
    this.publishLocal();
    this.emit();
  }

  setActiveFile(
    uri: vscode.Uri | undefined,
    ytext: Y.Text | undefined,
    fileId: string | null
  ): void {
    this.uri = uri;
    this.ytext = ytext;
    this.activeFileId = fileId;
    this.lastCursor = null;
    this.publishCurrentSelection(true);
    this.scheduleRender();
    this.emit();
  }

  remoteCollaborators(): CollaboratorAwareness[] {
    if (this.connection !== "connected") {
      return [];
    }
    return listCollaborators(this.awareness.getStates(), this.ydoc, {
      excludeClientId: this.awareness.clientID
    });
  }

  localIdentity(): { name: string; color: string; clientId: number } {
    return {
      name: this.displayName,
      color: this.color,
      clientId: this.awareness.clientID
    };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
    }
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
    }
    this.awareness.off("change", this.onAwarenessChange);
    this.awareness.setLocalState(null);
    this.clearDecorations();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private onAwarenessChange = ({
    added,
    removed
  }: {
    added: number[];
    updated: number[];
    removed: number[];
  }): void => {
    for (const clientId of removed) {
      this.disposeClient(clientId);
    }
    if (this.connection === "connected") {
      this.ensureUniqueColor();
    }
    if (added.length > 0 || removed.length > 0) {
      const remotes = this.remoteCollaborators();
      console.log(
        `[codesync] presence ${this.displayName} remotes=${remotes.length} names=${remotes.map((item) => item.user.name).join(",") || "-"}`
      );
    }
    this.scheduleRender();
    this.emit();
  };

  private onSelection(event: vscode.TextEditorSelectionChangeEvent): void {
    if (!this.uri || event.textEditor.document.uri.toString() !== this.uri.toString()) {
      return;
    }
    const selection = event.selections[0];
    if (!selection) {
      return;
    }
    this.publishSelection(selection, false);
  }

  private publishCurrentSelection(immediate = false): void {
    if (!this.uri || !this.ytext) {
      this.flushCursor(null);
      return;
    }
    const editor = vscode.window.visibleTextEditors.find(
      (item) => item.document.uri.toString() === this.uri?.toString()
    ) ?? vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.toString() !== this.uri.toString()) {
      this.flushCursor(null);
      return;
    }
    const selection = editor.selections[0] ?? editor.selection;
    this.publishSelection(selection, immediate);
  }

  private publishSelection(
    selection: vscode.Selection,
    immediate: boolean
  ): void {
    const document = this.document();
    if (!document) {
      return;
    }
    if (!this.ytext) {
      return;
    }
    const cursor = encodeCursor(
      this.ytext,
      document.offsetAt(selection.anchor),
      document.offsetAt(selection.active)
    );
    if (immediate) {
      this.flushCursor(cursor);
      return;
    }
    this.pendingCursor = cursor;
    if (this.publishTimer) {
      return;
    }
    this.publishTimer = setTimeout(() => {
      this.publishTimer = undefined;
      if (this.pendingCursor !== undefined) {
        this.flushCursor(this.pendingCursor);
        this.pendingCursor = undefined;
      }
    }, AWARENESS_THROTTLE_MS);
  }

  private flushCursor(cursor: EncodedCursor | null): void {
    if (this.disposed) {
      return;
    }
    this.lastCursor = cursor;
    this.publishLocal();
  }

  private publishLocal(): void {
    if (this.disposed) {
      return;
    }
    publishLocalAwareness(
      this.awareness,
      this.displayName,
      this.color,
      this.lastCursor,
      this.activeFileId
    );
  }

  private ensureUniqueColor(): void {
    const remotes = listCollaborators(this.awareness.getStates(), this.ydoc, {
      excludeClientId: this.awareness.clientID
    });
    const clash = remotes.find((remote) => remote.user.color === this.color);
    if (!clash || this.awareness.clientID < clash.clientId) {
      return;
    }
    const next = pickCollaboratorColor(
      this.displayName,
      this.awareness.clientID,
      remotes.map((remote) => remote.user.color)
    );
    if (next !== this.color) {
      this.color = next;
      this.publishLocal();
    }
  }

  private scheduleRender(): void {
    if (this.renderTimer) {
      return;
    }
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      this.render();
    }, 32);
  }

  private render(): void {
    if (this.disposed) {
      return;
    }
    if (this.connection !== "connected") {
      this.clearDecorations();
      return;
    }

    const remotes = this.remoteCollaborators().filter(
      (remote) => remote.fileId === this.activeFileId
    );
    const seen = new Set<number>();
    for (const remote of remotes) {
      seen.add(remote.clientId);
      const types = this.ensureTypes(remote);
      const selectionRanges: vscode.Range[] = [];
      const caret: vscode.DecorationOptions[] = [];
      if (remote.selection) {
        const start = Math.min(remote.selection.anchor, remote.selection.head);
        const end = Math.max(remote.selection.anchor, remote.selection.head);
        if (start !== end) {
          const range = this.rangeFromOffsets(start, end);
          if (range) {
            selectionRanges.push(range);
          }
        }
        const caretRange = this.rangeFromOffsets(
          remote.selection.head,
          remote.selection.head
        );
        if (caretRange) {
          caret.push({
            range: caretRange,
            hoverMessage: remote.user.name,
            renderOptions: {
              after: {
                contentText: ` ${remote.user.name} `,
                color: "#ffffff",
                backgroundColor: remote.user.color,
                margin: "0 0 0 4px"
              }
            }
          });
        }
      }
      this.setOnVisible(types.selection, selectionRanges);
      this.setOnVisible(types.caret, caret);
    }

    for (const clientId of this.types.keys()) {
      if (!seen.has(clientId)) {
        this.disposeClient(clientId);
      }
    }
  }

  private ensureTypes(remote: CollaboratorAwareness): ClientDecorations {
    const existing = this.types.get(remote.clientId);
    if (existing) {
      return existing;
    }
    const created: ClientDecorations = {
      selection: vscode.window.createTextEditorDecorationType({
        backgroundColor: colorWithAlpha(remote.user.color, 0.22),
        borderRadius: "2px",
        overviewRulerColor: remote.user.color,
        overviewRulerLane: vscode.OverviewRulerLane.Right,
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen
      }),
      caret: vscode.window.createTextEditorDecorationType({
        borderColor: remote.user.color,
        borderStyle: "solid",
        borderWidth: "0 0 0 2px",
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
      })
    };
    this.types.set(remote.clientId, created);
    return created;
  }

  private setOnVisible(
    type: vscode.TextEditorDecorationType,
    ranges: readonly vscode.Range[] | readonly vscode.DecorationOptions[]
  ): void {
    const editors = this.visibleEditors();
    if (editors.length === 0) {
      return;
    }
    for (const editor of editors) {
      editor.setDecorations(type, ranges);
    }
  }

  private visibleEditors(): vscode.TextEditor[] {
    if (!this.uri) {
      return [];
    }
    return vscode.window.visibleTextEditors.filter(
      (editor) => editor.document.uri.toString() === this.uri?.toString()
    );
  }

  private rangeFromOffsets(
    startOffset: number,
    endOffset: number
  ): vscode.Range | undefined {
    const document = this.document();
    if (!document) {
      return undefined;
    }
    const start = Math.max(0, Math.min(startOffset, document.getText().length));
    const end = Math.max(0, Math.min(endOffset, document.getText().length));
    return new vscode.Range(
      document.positionAt(start),
      document.positionAt(end)
    );
  }

  private document(): vscode.TextDocument | undefined {
    if (!this.uri) {
      return undefined;
    }
    return vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === this.uri?.toString()
    );
  }

  private disposeClient(clientId: number): void {
    const types = this.types.get(clientId);
    if (!types) {
      return;
    }
    this.setOnVisible(types.selection, []);
    this.setOnVisible(types.caret, []);
    types.selection.dispose();
    types.caret.dispose();
    this.types.delete(clientId);
  }

  private clearDecorations(): void {
    for (const clientId of [...this.types.keys()]) {
      this.disposeClient(clientId);
    }
  }

  private emit(): void {
    this.onChange(this.remoteCollaborators());
  }
}
