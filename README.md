
# CodeSync

**Real-Time, Host-Independent Collaborative Coding**

CodeSync is a real-time collaborative coding platform that enables multiple developers to simultaneously edit, synchronize, and manage shared codebases directly within Visual Studio Code.

Unlike traditional host-dependent collaboration tools, CodeSync is designed around a persistent, cloud-hosted synchronization architecture. Developers can collaborate on the same files without relying on any single participant's computer to remain online.

Changes are synchronized across connected users, persisted independently of their devices, and delivered to returning collaborators when they reconnect.

**The goal is simple: Code together, stay in sync, and keep building—even when collaborators disconnect.**

---

## Problem

Traditional collaborative development workflows often rely on Git-based coordination or temporary live-sharing sessions.

While these approaches are effective, they introduce limitations:

- **Host dependency:** Some live collaboration tools require the session host to remain online.
- **Concurrent editing:** Multiple developers modifying the same code can introduce conflicting changes.
- **Synchronization overhead:** Developers frequently need to commit, push, pull, or merge changes to stay synchronized.
- **Limited persistence:** Temporary collaboration sessions do not necessarily preserve an independently accessible shared workspace.
- **Collaboration visibility:** Developers may lack clear indicators of who is actively editing specific sections of code.

These limitations can interrupt collaborative development and make real-time teamwork more difficult.

---

## Solution

CodeSync aims to provide a persistent, real-time collaborative development environment integrated directly into Visual Studio Code.

The platform is designed to support:

- Real-time multi-user code editing
- Persistent, host-independent collaboration sessions
- Automatic synchronization of shared project files
- Colored cursors, user identities, and live editing indicators
- Conflict-free concurrent text synchronization using CRDTs
- Offline reconnection and recovery
- Optional line-level editing protection
- Secure workspace access and collaboration permissions

Unlike temporary live-sharing sessions, CodeSync will maintain shared project state independently of individual developers' computers.

When a developer disconnects, other collaborators can continue working. Upon reconnection, the returning developer receives the latest synchronized changes.

---

## Core Features (MVP)

### 1. Real-Time Collaborative Editing

Multiple developers can simultaneously edit the same source file within Visual Studio Code.

- Synchronize text changes through WebSockets
- Support concurrent insertions, modifications, and deletions
- Merge concurrent text operations using Yjs CRDTs
- Maintain consistent document state across connected clients

### 2. Host-Independent Collaboration

Collaboration sessions operate through a persistent synchronization server rather than a single developer's machine.

- Allow participants to disconnect independently
- Preserve shared documents after users leave
- Continue collaboration without the original session creator
- Restore synchronized document state when users reconnect

### 3. Live User Presence

Each connected developer is identified within the shared editing environment.

- Display collaborator names and assigned colors
- Show remote cursor positions and selections
- Highlight active editing regions
- Display connected collaborators within VS Code

### 4. Persistent File Synchronization

Shared documents are stored independently of individual client devices.

- Persist synchronized document state on the server
- Synchronize changes to local files when clients reconnect
- Support automatic recovery after temporary disconnections
- Prevent stale client copies from silently overwriting newer shared state

### 5. Multi-File Collaboration

Extend synchronization beyond individual documents to support shared development projects.

- Synchronize multiple source files
- Track shared workspace structure
- Handle file creation, modification, and deletion
- Maintain consistent project state across collaborators

---

## Advanced Features (Planned)

### Protected Editing Mode

CodeSync will introduce an optional line-level or range-level locking mechanism designed to prevent conflicting modifications to actively edited code.

- Assign temporary editing locks to users
- Highlight protected code regions using collaborator colors
- Prevent unauthorized edits to locked regions
- Automatically release inactive or disconnected locks
- Support lock requests and ownership transfers

Unlike conventional concurrent editing, Protected Editing Mode will provide explicit control over which developer can modify a particular code region.

### Version History and Recovery

- Maintain historical document revisions
- Restore previous file states
- Track changes across collaboration sessions
- Recover from accidental deletions or unwanted modifications

### Workspace Permissions

- Authenticate collaborating developers
- Support workspace owners, editors, and viewers
- Restrict unauthorized access to shared codebases
- Manage collaboration invitations and permissions

---

## Architecture Overview

CodeSync follows a client-server architecture with persistent shared document synchronization.

### VS Code Extension

**Technologies:** TypeScript, VS Code Extension API, Yjs

Responsibilities:

- Integrate collaboration features into Visual Studio Code
- Observe and synchronize local document changes
- Apply remote document updates to local editors
- Display collaborator cursors, selections, and identities
- Manage collaboration sessions and connection status

### Synchronization Server

**Technologies:** Node.js, TypeScript, WebSockets, Yjs, PostgreSQL (`pg`)

Responsibilities:

- Maintain shared collaborative document state
- Persist Yjs binary snapshots before broadcasting updates
- Restore rooms from PostgreSQL before accepting clients
- Synchronize concurrent edits using CRDT operations
- Manage active collaboration sessions
- Track connected users and collaboration presence
- Recover document state after server restarts and client reconnects

### Persistence Layer

**Technologies:** PostgreSQL 16, Docker Compose (local development)

Responsibilities:

- Store each session's Yjs document as binary `BYTEA` state
- Reconstruct an accurate `Y.Doc` after process restart
- Fail clearly when the database is unavailable (no silent in-memory fallback in production)
- Keep a derived text preview for inspection only — not the source of truth

### Infrastructure

**Technologies:** Docker, GitHub Actions

Responsibilities:

- Containerize backend services
- Provide reproducible development environments
- Run automated tests and integration checks
- Support future cloud deployment

---

## Synchronization Model

CodeSync uses **Yjs**, a Conflict-Free Replicated Data Type (CRDT) framework, to coordinate concurrent text editing.

Each collaborating client maintains a synchronized representation of the shared document.

When a developer makes a change:

1. The VS Code extension captures the local edit.
2. The edit is applied to the local Yjs document.
3. The resulting synchronization update is transmitted through WebSockets.
4. The synchronization server distributes the update to connected collaborators.
5. Remote clients apply the update to their corresponding documents.
6. Shared document state is persisted for recovery and future sessions.

Yjs is designed to merge concurrent text operations so replicas eventually converge on consistent document contents.

However, synchronized text does not necessarily guarantee syntactically valid or logically correct code. Version history and optional protected editing will provide additional safeguards.

---

## Host-Independent Collaboration

A central objective of CodeSync is eliminating dependence on the original collaboration host.

### Example Scenario

1. Roshan creates a CodeSync workspace and invites Bob.
2. Both developers open the same source file in VS Code.
3. Roshan modifies one function while Bob edits another.
4. Changes synchronize between both developers in real time.
5. Roshan closes his laptop and disconnects.
6. Bob continues editing without interruption.
7. The synchronization server persists Bob's changes.
8. Roshan reconnects later and receives the latest document state.
9. Both developers converge on the same synchronized file contents.

While a device is offline, its local files cannot be updated remotely. CodeSync will synchronize the persisted changes when the device reconnects.

---

## Tech Stack

### VS Code Integration
- TypeScript
- Visual Studio Code Extension API
- VS Code Decorations API

### Real-Time Collaboration
- Yjs (CRDT)
- WebSockets
- Awareness and Presence Protocols

### Backend
- Node.js
- TypeScript
- Yjs Synchronization Server
- `pg` (PostgreSQL client)

### Database
- PostgreSQL

### Infrastructure and DevOps
- Docker
- Git and GitHub
- GitHub Actions (planned)
- Cloud Deployment (planned)

---

## Development Roadmap

### Phase 1 — Project Foundation
- [x] Initialize the VS Code extension
- [x] Create the Node.js synchronization server
- [x] Establish WebSocket communication
- [x] Configure local development environment

### Phase 2 — Real-Time Editing
- [x] Integrate Yjs document synchronization
- [x] Synchronize edits between two VS Code instances
- [x] Support simultaneous insertions and deletions
- [x] Verify document convergence across clients

### Phase 3 — Persistent Collaboration
- [x] Implement server-side document persistence
- [x] Restore document state after server restarts
- [x] Support independent collaborator disconnections
- [x] Synchronize returning clients without overwriting newer changes

### Phase 4 — Collaborative User Experience
- [x] Display collaborator names and assigned colors
- [x] Render remote cursors and selections
- [x] Implement session creation and joining
- [x] Display live connection and synchronization status

### Phase 5 — Project-Wide Synchronization
- [ ] Support multiple shared files
- [ ] Synchronize file creation, deletion, and renaming
- [ ] Handle local filesystem changes
- [ ] Resolve offline synchronization edge cases

### Phase 6 — Protected Editing
- [ ] Implement temporary line and range locks
- [ ] Display protected regions using collaborator colors
- [ ] Enforce lock ownership during edits
- [ ] Implement lock expiration and renewal
- [ ] Support optional protected and unrestricted editing modes

### Phase 7 — Reliability and Deployment
- [ ] Implement authentication and workspace permissions
- [ ] Add automated concurrency and reconnection tests
- [ ] Implement version history and recovery
- [ ] Containerize backend services
- [ ] Configure CI/CD
- [ ] Deploy persistent synchronization infrastructure

---

## Project Status

**Status: Milestone 3 complete (live cursors, selections, and presence)**

The repository now contains a durable local prototype with collaborator awareness:

- TypeScript monorepo with a VS Code extension, Yjs WebSocket server, and shared libraries
- Real-time collaborative editing of one selected file
- Concurrent inserts/deletes that converge via Yjs CRDTs
- Host-independent sessions backed by PostgreSQL
- Server restart recovery from persisted Yjs binary state
- Named collaborators, remote carets, and selection highlights
- Status bar and Collaborators view for connection and presence
- Offline Yjs edits that merge on reconnect while a session stays open
- Automated protocol, persistence, and awareness tests

Not in Milestone 3: multi-file workspaces, protected editing, authentication, or cloud hosting.

---

## Repository Layout

```text
CodeSync/
├── apps/
│   ├── vscode-extension/   # VS Code client: commands, binding, presence, status
│   └── sync-server/        # Host-independent Yjs WebSocket server
│       ├── migrations/     # PostgreSQL schema
│       └── src/            # rooms, stores, CLI
├── packages/
│   └── shared/             # Protocol constants, IDs, Yjs text helpers
├── tests/                  # Protocol and PostgreSQL integration tests
├── fixtures/               # Sample workspaces for two Extension Hosts
├── docker-compose.yml      # Local PostgreSQL 16
├── .env.example            # Database URL template (no secrets)
└── package.json            # npm workspaces root
```

The extension never hosts the session. It is a client of `apps/sync-server`. Document identity is a shared session ID (`cs-…`), not a local absolute path.

---

## Milestone 1 Architecture

```text
VS Code A  --Yjs update-->  Sync Server (in-memory Y.Doc)  --Yjs update-->  VS Code B
     ^                              |                                         |
     |                              |  room stays alive after disconnects     |
     +-------- reconnect pulls authoritative CRDT state ----------------------+
```

**Editor binding.** Local `onDidChangeTextDocument` events become Y.Text inserts/deletes tagged `codesync-local`. Remote Y.Text deltas become `WorkspaceEdit`s. Local-origin transactions and in-flight remote applies are ignored so VS Code events cannot ping-pong through Yjs.

**Initial sync policy.** After the Yjs handshake:

1. If the shared document is empty, the client seeds it from the local editor.
2. If the shared document already has content, that content replaces the local editor buffer.
3. A joining client's stale file must not overwrite newer shared state.

**Persistence in Milestone 1.** Rooms were kept in server memory even after every client disconnects. Restarting the server lost document state.

---

## Milestone 2 Architecture

```text
VS Code A  --Yjs update-->  Sync Server  --persist snapshot-->  PostgreSQL (BYTEA)
     ^                         |  then broadcast
     |                         v
     |                    in-memory Y.Doc (restored before clients join)
     +-------- reconnect / restart pulls persisted CRDT state ---------- VS Code B
```

The production CLI **requires** `DATABASE_URL` and refuses to start if PostgreSQL is unreachable. Protocol tests may inject an in-memory `DocumentStore`; that store is not used by `npm run dev:server`.

### Persistence design

Each session ID is the primary key of a `sessions` row:

| Column | Type | Role |
| --- | --- | --- |
| `session_id` | `TEXT PRIMARY KEY` | Shared document identity (`cs-…`) |
| `yjs_state` | `BYTEA NOT NULL` | `Y.encodeStateAsUpdate()` snapshot — source of truth |
| `content_preview` | `TEXT` | Derived UTF-8 text for debugging only |
| `updated_at` | `TIMESTAMPTZ` | Last successful persist |

**Why snapshots instead of an append-only update log?** A full Yjs update snapshot reconstructs the exact `Y.Doc`, including CRDT metadata, with a single `Y.applyUpdate` on restore. It avoids log-compaction machinery at this scale (one document per session, local development). The cost is writing the whole document on each persist. An update log would be a better fit later for very large documents or high-frequency history; it is not required for Milestone 2 reliability.

Writes are **serialized per session**. Concurrent edits apply to the in-memory `Y.Doc` first (Yjs protocol), then a single persist chain encodes the latest snapshot, waits for PostgreSQL, and only then broadcasts the incremental updates to other clients.

### Durability guarantees

- A remote client is not sent an update until PostgreSQL has accepted the snapshot that includes it.
- Database write failures are logged, the update is **not** broadcast, and the persist is retried on the next mutation or during shutdown.
- Server shutdown waits for outstanding persist operations (`waitForIdle`) before closing rooms.
- A room is restored from PostgreSQL **before** the WebSocket upgrade completes. Clients never sync against an empty in-memory document that would overwrite durable state.
- Production does not fall back to volatile memory if PostgreSQL is down.

**Crash window (honest limitation).** The y-websocket protocol applies an update on the originator immediately, then sends it to the server. CodeSync does **not** add a client-visible durable acknowledgment (that would be a protocol change). If the server process dies after applying an update in memory and before PostgreSQL commits, and the originator then destroys its `Y.Doc` (Leave Session), that update can be lost. If the originator stays in the session and reconnects with the same `Y.Doc`, Yjs can still merge the unsynced operations.

### Offline reconciliation

| Case | Behavior |
| --- | --- |
| Rejoin with a **stale local file** after Leave, or a new editor opening the session | Persisted shared Yjs state wins (`planInitialSync` → `apply-shared`). The file is not CRDT-merged. |
| **Same session still open**, WebSocket dropped, user keeps typing | Edits stay on the live `Y.Doc` and merge through Yjs on reconnect. |
| **Server restart** while clients remain in session | Provider reconnects; server restores from PostgreSQL first; client Yjs state merges. |
| Two clients reconnect with concurrent Yjs operations | Yjs merges. Not last-write-wins. |

Leaving a session destroys the local `Y.Doc`. File-only edits made after Leave are **not** treated as unsynchronized CRDT updates.

---

## Milestone 3 Architecture

```text
VS Code A  --Yjs sync + awareness-->  Sync Server  --broadcast-->  VS Code B
              |                         |
              |                         +-- document snapshots --> PostgreSQL
              |                         +-- awareness is in-memory only
              v
     decorations: caret, name label, selection highlight
     Collaborators view + status bar
```

Awareness uses the existing y-websocket `MESSAGE_AWARENESS` channel (`y-protocols/awareness`). There is no second WebSocket server.

Each client publishes:

```text
{
  user: { name, color },
  cursor: { anchor: relativePosition, head: relativePosition } | null
}
```

Cursor and selection are **Yjs relative positions** encoded as byte arrays, not raw `{line,character}` offsets, so they stay anchored when someone else inserts or deletes text.

Awareness is **ephemeral**:

- It is never written to PostgreSQL.
- Disconnect removes that client's awareness ids on the server.
- A server restart restores the document from Postgres and starts with an empty awareness map. Reconnecting clients republish their own state.

### Display names and colors

Set `codesync.displayName` in workspace or user settings. Fixture workspaces default to Roshan / Bob for local two-window testing; those names are not hardcoded in production code.

If the setting is empty, CodeSync prompts on start/join and remembers the answer in extension global state. Changing `codesync.displayName` updates awareness without restarting the server.

Color is derived from `name + clientId` so two people named Bob still get distinct colors. Colors stay stable for the life of that client's `Y.Doc`. Incoming names and colors are sanitized (max 32 characters, `#rrggbb` only). Invalid payloads are ignored rather than rendered.

### Presence UI

- **Editor:** remote caret (colored bar), name label as a decoration (not file text), translucent selection highlight, overview-ruler mark.
- **Status bar:** connecting, reconnecting, connected (with collaborator count), error, session ended / idle.
- **CodeSync activity bar → Collaborators:** session status, local user marked “you”, remote names. While reconnecting, remotes are cleared so stale users are not shown as online.

The local user is never drawn as a remote cursor.

### Reconnection

| Event | Presence | Document |
| --- | --- | --- |
| WebSocket drop, session still open | Status becomes Reconnecting; remote decorations clear | Local `Y.Doc` kept |
| Server comes back | Awareness republished; remotes reappear | CRDT merge / Postgres restore |
| Leave Session | Local awareness removed; others see the user vanish | Document remains on the server |
| Server process restart | All awareness gone until clients reconnect | Restored from PostgreSQL |

---

## Local Development

Requirements: Node.js 20+, npm, and Docker Desktop (for PostgreSQL).

```bash
cp .env.example .env
npm install
npm run db:up
npm run db:migrate
npm test
npm run build
npm run dev:server
```

The server listens on `ws://127.0.0.1:1234` and `http://127.0.0.1:1234/health`. Health reports `persistence: "postgres"` and `database: "connected"` when PostgreSQL is up.

### Manual test with two editor windows

Cursor and Grok Build **cannot** run two Extension Development Host debug sessions at once. The `extensionHost` debugger reuses the current window and ignores `--user-data-dir`. Launch two **separate app processes** instead.

1. Start PostgreSQL (`npm run db:up`) and confirm the sync server is running (`http://127.0.0.1:1234/health` should show `"database":"connected"`). If it is not: `cp .env.example .env` then `npm run start:server`.
2. In a repo terminal, run:

   ```bash
   npm run dev:hosts
   ```

   Or: **Run and Debug** (`⇧⌘D`) → **CodeSync: Two Independent Editors**.

3. Two new editor windows should open: `workspace-a` (Roshan) and `workspace-b` (Bob). They use separate `--user-data-dir` and `--extensions-dir` folders under `.vscode-test-user-data/`.
4. In window A, open `shared.txt`. Keep that tab open.
5. Command Palette (`⇧⌘P`) → **CodeSync: Start Collaboration Session**. The session ID is copied. Status bar should show `CodeSync cs-…`.
6. In window B, open `shared.txt`. Command Palette → **CodeSync: Join Collaboration Session** → paste the ID → **Join**.
7. Type in A; B should update. Type in B; A should update.
8. Edit different lines at the same time. Both buffers should converge.
9. Move the caret in A; B should show a named Roshan cursor. Select text in B; A should show Bob's highlight.
10. Open the **CodeSync** activity bar. Both names should appear. Status bar count should be `· 2`.
11. In A: **CodeSync: Leave Collaboration Session**. B should drop Roshan from Collaborators. Keep typing in B.
12. In A, join the same session ID again. A should catch up to B and presence should return.

Do **not** start **Extension Host A (single, debugger)** and **Extension Host B (single, debugger)** together. Those configs are only for debugging one client at a time.

Fixture workspaces pre-set `codesync.displayName` to Roshan / Bob and `codesync.serverUrl` to `ws://127.0.0.1:1234`.

### Server restart recovery (manual)

This is the Milestone 2 GUI check. Do not skip recording the session ID.

1. `npm run db:up` then `npm run start:server` (or `npm run dev:server`).
2. `npm run dev:hosts` — open `shared.txt` in both windows.
3. Window A: **CodeSync: Start Collaboration Session**. Copy the session ID.
4. Window B: **CodeSync: Join Collaboration Session** with that ID.
5. Edit from both sides until the buffers match. Note a distinctive string.
6. Both windows: **CodeSync: Leave Collaboration Session**.
7. Stop the sync server only (`Ctrl+C`). Leave PostgreSQL running. Do **not** run `docker compose down -v`.
8. `npm run start:server` again.
9. Both windows: join the **same** session ID. Open `shared.txt` first.
10. Both editors should show the distinctive string from step 5. Continue editing; both sides should still converge.

Automated coverage for restart, stale-file rejoin, and offline Yjs merge lives in `tests/persistence.test.ts`. Awareness protocol coverage is in `tests/awareness.test.ts`. The GUI steps were **not** claimed as passed by this implementation work; run them locally to confirm the editor hosts.

### Live cursors and presence (manual)

1. `npm run db:up` then `npm run start:server`.
2. `npm run dev:hosts` — open `shared.txt` in both windows.
3. Create and join the same session.
4. Confirm **Collaborators** lists Roshan (you) and Bob, and the other window shows the inverse.
5. Move Roshan's caret; Bob's editor should show a named cursor. Reverse the check.
6. Select several lines in either editor; the other should show a matching-colored highlight.
7. Leave from one window; the remaining window should drop that collaborator immediately.
8. Rejoin; presence and cursors should return without restarting the extension.
9. Restart only the sync server. Shared text should still be there after rejoin. Cursors return only after both clients are connected again.

### Docker Compose and persistence commands

| Command | Purpose |
| --- | --- |
| `npm run db:up` | Start PostgreSQL 16 with a named volume (`codesync-pgdata`) |
| `npm run db:migrate` | Apply `apps/sync-server/migrations` (also runs automatically on server start) |
| `npm run dev:server` | Start the sync server with watch mode (`DATABASE_URL` required) |
| `npm run start:server` | Start the sync server once |
| `Ctrl+C` | Stop the sync server; waits for outstanding persists |
| `npm run db:down` | Stop the Postgres container **without** deleting the volume |
| `npm test` | Protocol, awareness, and PostgreSQL integration tests |
| `npm run db:psql` | Inspect rows: `\dt` then `SELECT session_id, length(yjs_state), left(content_preview, 80), updated_at FROM sessions;` |
| `docker compose down -v` | Manual cleanup only: deletes `codesync-pgdata`. Never run this from scripts. |

Restarting only the Node server must not wipe sessions. Restarting the Postgres container without `-v` also keeps data.

### Commands

| Command | Purpose |
| --- | --- |
| `CodeSync: Start Collaboration Session` | Create a session ID and share the current file |
| `CodeSync: Join Collaboration Session` | Join an existing session with the current file |
| `CodeSync: Leave Collaboration Session` | Disconnect this editor |
| `CodeSync: Copy Session ID` | Copy the active session ID |

---

## Known Limitations (Milestone 3)

- One shared document per session. Project-wide file trees are Milestone 4.
- Only the primary VS Code selection is published (multi-cursor extras are ignored).
- Awareness is not durable. A server restart briefly shows no remote collaborators until clients reconnect.
- Name labels are decoration overlays. They can overlap dense text and are not a separate UI widget.
- Display-name changes apply to awareness immediately but do not rewrite the assigned color until the client starts a new `Y.Doc` (leave and rejoin).
- The y-websocket protocol has no durable client ack. Originator-local edits can be lost if the server dies before PostgreSQL commits **and** the client then destroys its `Y.Doc`.
- After a persist failure, other clients do not receive the update until a later successful save. The in-memory room may be ahead of PostgreSQL until that retry.
- If PostgreSQL goes down after the server has already started, existing rooms keep serving in-memory state; new persists fail closed (no broadcast). New rooms cannot be restored.
- Leaving a session and editing the file afterward is not offline CRDT editing. Rejoin applies persisted shared state.
- If two clients seed an empty room at the exact same instant with different local files, Yjs will merge both inserts (possible duplication). Join sequentially after the first seed for predictable results.
- Shared text is written into the editor buffer; saving to disk is still a normal VS Code save.
- The development server has no authentication. Do not expose it or PostgreSQL on a public network. Compose binds Postgres to localhost:5432 for local use only.

---

## Project Vision

CodeSync aims to make real-time collaborative programming as seamless as editing a shared document, while preserving the flexibility of local development environments.

By combining distributed synchronization, persistent cloud storage, and native editor integration, CodeSync seeks to provide a collaborative coding experience that continues even when individual developers disconnect.

**Code together. Stay in sync.**
