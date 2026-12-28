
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

## Advanced Features

### Protected Editing Mode

CodeSync includes an optional line-level or range-level locking mechanism designed to prevent conflicting modifications to actively edited code.

- Assign temporary editing locks to collaborators (server-issued owner IDs, not display names)
- Whole-file locks give the owner exclusive edit, rename, move, and delete control
- Highlight protected code regions using collaborator colors
- Reject unauthorized Yjs updates and blocked filesystem ops before they become shared state
- Automatically release inactive or disconnected locks
- Keep unrestricted Yjs editing when the mode is off

Unlike conventional concurrent editing, Protected Editing Mode provides explicit control over which collaborator can modify a particular code region. It is collaborative coordination, not identity-secure access control (Milestone 6).

### Version History and Recovery

- Maintain historical document revisions
- Restore previous file states
- Track changes across collaboration sessions
- Recover from accidental deletions or unwanted modifications

### Workspace Permissions

Host-approved participant access is local and free. It does **not** use OAuth, cloud identity providers, or paid services.

- Persistent Ed25519 device identity (private key in VS Code SecretStorage)
- Invitation token plus explicit host approval before any project data
- Host can approve, deny, or revoke a participant; rotation invalidates unused invitations
- Cryptographic device identity does **not** prove real-world human identity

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
- [x] Support multiple shared files
- [x] Synchronize file creation, deletion, and renaming
- [x] Handle local filesystem changes
- [x] Resolve offline synchronization edge cases (documented limits)

### Phase 6 — Protected Editing
- [x] Implement temporary line and range locks
- [x] Display protected regions using collaborator colors
- [x] Enforce lock ownership during edits
- [x] Implement lock expiration and renewal
- [x] Support optional protected and unrestricted editing modes

### Phase 6.5 — Safe joining and virtual workspaces
- [x] Default virtual join that does not write the joiner’s local disk
- [x] Explicit local checkout into an empty folder
- [x] Existing-folder sync with conflict preview (no silent overwrite)
- [x] Export a snapshot without live synchronization
- [x] Host continues editing the original local project

### Phase 7 — Reliability and Deployment
- [x] Production configuration, health/readiness, container image, and deployment docs (Milestone 6.1)
- [x] Implement authentication and workspace permissions (Phase 6.2)
- [ ] Add automated concurrency and reconnection tests
- [ ] Implement version history and recovery
- [ ] Configure CI/CD
- [ ] Deploy persistent synchronization infrastructure on a public host

---

## Project Status

**Status: Milestone 6.2 complete (host-approved access; revocation UX; not a public-internet hardening suite)**

The repository now contains a durable local prototype with collaborator awareness, project sessions, optional server-enforced locks, non-destructive project joining, and a production-ready **configuration** path for the Node.js sync server:

- TypeScript monorepo with a VS Code extension, Yjs WebSocket server, and shared libraries
- Real-time collaborative editing of one selected file **or** an entire workspace
- Concurrent inserts/deletes that converge via Yjs CRDTs
- Host-independent sessions backed by PostgreSQL
- Server restart recovery of single-file documents and whole project trees
- Named collaborators, remote carets, and file-scoped selection highlights
- Status bar, Collaborators view, and Locks view
- Offline Yjs edits that merge on reconnect while a session stays open
- Shared file and folder create / rename / move / delete
- Optional session-wide protected editing with whole-file and range locks
- Default virtual join (`codesync://`) that never writes the joiner’s existing local files
- Explicit local checkout, existing-folder conflict review, and snapshot export
- Automated protocol, persistence, awareness, project, lock, join-safety, access-control, and production-config tests
- Environment-based listen address, `wss://` client URLs, `/health` + `/ready`, Docker image, and documented PostgreSQL migrations

Not in this milestone: public cloud deployment, VSIX publishing, browser IDE, Git, version history, or fully lazy Yjs sync (the room still transfers the whole document; virtual join only avoids **disk** writes). Host-approved device access is on; the stack is still not a public-internet hardening suite.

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
│   └── shared/             # Protocol constants, IDs, Yjs text helpers, project model, locks
├── tests/                  # Protocol and PostgreSQL integration tests
├── fixtures/               # Sample workspaces for two Extension Hosts
├── docker-compose.yml      # Local PostgreSQL 16; optional `app` profile for the sync server
├── Dockerfile              # Production image for the sync server
├── .env.example            # Environment template (no secrets)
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
| `content_preview` | `TEXT` | Derived UTF-8 text (file) or path listing (project) for debugging only |
| `session_kind` | `TEXT` | `file` or `project` (migration `002_session_kind.sql`) |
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

The server listens on `ws://127.0.0.1:1234`. HTTP probes:

- `GET /health` — process is up and PostgreSQL answers (`ok`, `persistence`, `database`). It does **not** list rooms or document contents.
- `GET /ready` — same database check; use this for orchestrator readiness.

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
5. Command Palette (`⇧⌘P`) → **CodeSync: Start Collaboration Session**. The session ID **and invitation** are copied. Status bar should show `CodeSync cs-…`. Note the device fingerprint.
6. In window B, open `shared.txt`. Command Palette → **CodeSync: Join Collaboration Session** → paste the session ID → paste the `inv-…` invitation → **Join**. Window A must **Approve** Bob’s fingerprint (verify out of band if the file is confidential) before B receives any text.
7. Type in A; B should update. Type in B; A should update.
8. Edit different lines at the same time. Both buffers should converge.
9. Move the caret in A; B should show a named Roshan cursor. Select text in B; A should show Bob's highlight.
10. Open the **CodeSync** activity bar. Both names should appear. Status bar count should be `· 2`.
11. In A: **CodeSync: Leave Collaboration Session**. B should drop Roshan from Collaborators. Keep typing in B.
12. In A, join the same session ID again. A should catch up to B and presence should return.

Do **not** start **Extension Host A (single, debugger)** and **Extension Host B (single, debugger)** together. Those configs are only for debugging one client at a time.

Fixture workspaces pre-set `codesync.displayName` to Roshan / Bob and `codesync.serverUrl` to `ws://127.0.0.1:1234`. They also include a small `src/` tree for project-session checks.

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
| `npm run start:server` | Start the sync server once (development defaults) |
| `npm run start:server:prod` | Same CLI with `NODE_ENV=production` (bind `0.0.0.0` unless `HOST` is set) |
| `npm run start:stack` | Build and run Postgres **and** the sync-server container (`--profile app`) |
| `Ctrl+C` | Stop the sync server; drains rooms and waits for outstanding persists |
| `npm run db:down` | Stop the Postgres container **without** deleting the volume |
| `npm test` | Protocol, awareness, and PostgreSQL integration tests |
| `npm run db:psql` | Inspect rows: `\dt` then `SELECT session_id, length(yjs_state), left(content_preview, 80), updated_at FROM sessions;` |
| `docker compose down -v` | Manual cleanup only: deletes `codesync-pgdata`. Never run this from scripts. |

Restarting only the Node server must not wipe sessions. Restarting the Postgres container without `-v` also keeps data.

### Commands

| Command | Purpose |
| --- | --- |
| `CodeSync: Start Collaboration Session` | Create a session ID and share the **current file** |
| `CodeSync: Join Collaboration Session` | Join an existing **file** session with the current file |
| `CodeSync: Leave Collaboration Session` | Disconnect this editor (file or project) |
| `CodeSync: Copy Session ID` | Copy the active session ID |
| `CodeSync: Start Project Collaboration` | Share the **opened workspace folder** (host stays on those local files) |
| `CodeSync: Join Project Collaboration` | Join a project session (virtual workspace by default) |
| `CodeSync: Leave Project Collaboration` | Leave an active project session |
| `CodeSync: Copy Project Session ID` | Copy the active **project** session ID |
| `CodeSync: Export Shared Project` | Write a snapshot to an empty folder **without** live sync |
| `CodeSync: Enable Protected Editing` | Turn on session-wide lock enforcement (off by default) |
| `CodeSync: Disable Protected Editing` | Release every lock and return to unrestricted Yjs |
| `CodeSync: Lock Current File` | Reserve the active shared file for this collaborator |
| `CodeSync: Lock Selected Lines` | Reserve the selected lines (expanded to full lines) |
| `CodeSync: Unlock My File` | Release this collaborator's locks on the active file |
| `CodeSync: Unlock My Selection` | Release this collaborator's locks that overlap the selection |
| `CodeSync: Show Active Locks` | List current locks, owners, and remaining lease time |
| `CodeSync: Copy Invitation` | Host: copy the current invitation token (a secret) |
| `CodeSync: Rotate Invitation` | Host: invalidate the old token; pending joiners are disconnected |
| `CodeSync: Show Device Fingerprint` | Show this device’s key fingerprint (not a person’s identity) |
| `CodeSync: Approve Participant` | Host: admit a pending device |
| `CodeSync: Deny Participant` | Host: reject a pending device |
| `CodeSync: Revoke Participant` | Host: disconnect an approved device and block reconnect |

---

## Milestone 4 Architecture

```text
VS Code A (workspace)  --one Y.Doc-->  Sync Server  --BYTEA snapshot-->  PostgreSQL
        |                                 |
        |  meta.kind = "project"          +-- restore whole Y.Doc before clients
        |  entries: fileId → {path, kind}
        |  Y.Text("cs-file:<fileId>") per text file
        v
VS Code B joins virtually (`codesync://…`) or into an explicit local copy
```

### Single-file vs project sessions

| | File session | Project session |
| --- | --- | --- |
| Commands | Start / Join Collaboration Session | Start / Join Project Collaboration |
| Identity | Session ID `cs-…` | Same ID format; `meta.kind = "project"` |
| Shared state | `Y.Text("content")` | One `Y.Doc` with a path manifest plus `Y.Text("cs-file:<id>")` per file |
| Persistence | One BYTEA snapshot | The **same** BYTEA snapshot of that `Y.Doc` |
| Leave on editor close | Yes | No — the workspace session stays open |
| Cursors | One document | Scoped by `fileId` so Bob’s caret is not drawn in the wrong file |

Both modes keep the existing WebSocket room, persist-then-broadcast path, and ephemeral awareness. Project mode does **not** add another service.

### Why one Y.Doc

A single document keeps restore atomic: PostgreSQL already stores `Y.encodeStateAsUpdate()`. Splitting files into many Y.Docs would need extra coordination to restore a consistent tree. At this scale (local workspaces, excluded vendor trees, 512 KB text cap) one document is the simpler reliable design.

**File identity is not the path.** Each file and folder gets a stable `f-` id. Rename and move update the path metadata. Concurrent creates at the same path keep the lexicographically smallest id as the occupant; extra ids are conflicts, not silent overwrites. A rename onto an occupied path fails with `occupied` rather than deleting the other file.

### Initial sharing

Starting a project session scans the current workspace folder, shows a preview of text files that will be shared, and requires confirmation. Defaults exclude `node_modules`, `.git`, `.env` / `.env.*`, build outputs, `.DS_Store`, and similar. Extra patterns go in `codesync.exclude`. Binary files (NUL in the first 8 KB, or a non-text extension) and files over 512 KB are listed as omitted: they occupy a manifest row so the path is visible, but they are not CRDT-merged.

Joining **never writes the currently open folder** unless the joiner explicitly chooses a local mode. The default is a virtual workspace (`codesync://<session-id>/…`). Create Local Copy requires an empty destination. Sync Existing Folder shows a diff preview and will not publish keep-local files. Export writes a snapshot without attaching live sync.

Late joiners receive the current Yjs state after the handshake. After sync completes, CodeSync hydrates **every** shared text file in one sequential pass: open tabs get a WorkspaceEdit, closed files are written to disk. Joiner disk events cannot replace non-empty Y.Text. Concurrent `applyEdit` calls are queued so one file’s contents cannot land in another. Stale fixture buffers are not published into Yjs. Absolute paths are never used as identity; only workspace-relative POSIX paths are stored, and `../` traversal is rejected.

Developer logs (no file bodies): `[codesync] hydrate-file path=src/utils.ts id=f-… sharedLen=… localLen=… action=write-disk`.

Each text file is a top-level named `Y.Text` (`cs-file:<fileId>`), the same CRDT mechanism as single-file sessions, keyed by the stable file id rather than the path.

### File and folder synchronization

Local `vscode.workspace` file events (create, delete, rename) update the shared manifest. Remote manifest changes are applied with `vscode.workspace.fs`. A short apply window ignores echo events so a remote write does not bounce back as a new local operation.

Conflict policy:

- **Same-file text:** Yjs merge. Not last-write-wins.
- **Two files created at the same path:** smallest `fileId` is the occupant; the other id remains in the map for inspection (`conflictingPathIds`) rather than deleting user data blindly.
- **Rename onto an occupied path:** rejected. The user is warned. The occupant is left in place.
- **Folder rename/move:** descendant paths are rewritten from the same ids.
- **Folder delete:** removes the folder and its descendants from the shared tree only.

If a destructive operation is ambiguous, CodeSync prefers reporting the conflict over deleting unrelated local files.

### Presence across multiple files

Awareness stays ephemeral (not persisted). Each client publishes `fileId` for the active editor. Remote carets render only when that id matches the file you have focused. Switching tabs updates awareness. The Collaborators view still lists everyone in the **project**, not only the current file.

### Offline and reconnection

| Case | Behavior |
| --- | --- |
| WebSocket drop, project session still open | Local `Y.Doc` kept. Text edits, and FS ops that go through that doc, merge on reconnect. |
| Server restart | Room restored from the project snapshot **before** clients sync. Awareness republished. |
| Leave, then rejoin | New `Y.Doc`. Shared snapshot wins for matching paths. Local-only files made after Leave are **not** CRDT-merged into the project. |
| Offline FS while **not** in a session | Not reconciled. Open a project session to share. |

Full offline filesystem three-way merge after Leave is **out of scope** for Milestone 4 because it risks duplicating or deleting trees. Stay in the session (even disconnected) if you need CRDT merge.

### Local testing (project GUI)

Do **not** treat these steps as already passed. Confirm them yourself.

1. `npm run db:up` then `npm run start:server`.
2. `npm run dev:hosts` — Workspace A (Roshan) and Workspace B (Bob).
3. In A: Command Palette → **CodeSync: Start Project Collaboration** → confirm the share preview. Copy the ID.
4. In B: **CodeSync: Join Project Collaboration** → paste the ID **and invitation** → wait for A to approve the fingerprint → keep the default **Open Virtual Workspace**. Bob’s Calculator (or fixture) files on disk must not change.
5. B should show a `codesync://` folder with A's `README.md`, `package.json`, and `src/` tree. Open the virtual `src/main.ts`; it should match Roshan. Bob’s original local `src/main.ts` must still be his own file.
6. Roshan edits `src/main.ts`. Bob’s file updates without saving.
7. Bob edits `src/utils.ts`. Roshan sees it.
8. Both type in `src/main.ts` at once. The buffers converge.
9. Roshan creates `src/extra.ts`. Bob receives the file.
10. Bob renames `src/extra.ts`. Roshan sees the rename; the file id is unchanged.
11. Delete a shared file; the other workspace removes that shared path. Unrelated local files stay.
12. Switch tabs: a remote cursor in `main.ts` must not appear in `utils.ts`.
13. Disconnect Bob’s network or reload the window and rejoin; the tree and text catch up.
14. Restart only the Node server. Join the same project ID. The complete tree is restored.

Single-file commands and `shared.txt` still work for Milestone 1–3 checks.

---

## Milestone 5 Architecture

Protected editing is **optional and off by default**. While it is off, CodeSync is the same unrestricted Yjs session as Milestones 1–4. Enabling it is a **session-wide** switch: every connected collaborator sees the same on/off state. Individual clients cannot believe protection is enabled while others believe it is disabled.

```text
VS Code A  --Yjs update-->  Sync Server
                              |  if protection ON:
                              |    trial-apply on a copy
                              |    diff Y.Text spans vs locks
                              |    reject: drop (no persist, no broadcast)
                              |    accept: persist-then-broadcast (unchanged M2 path)
VS Code B  <--lock state----- |  MESSAGE_LOCK=4 JSON frames on the same WebSocket
```

### Why the server must gate writes

Yjs binary updates do not carry a trustworthy user-intent range or a stable author identity. A naive design that broadcasts Bob’s update and then tries to undo it in the UI is not enforcement: the unauthorized ops would already be shared CRDT state.

When protection is on, the room intercepts client `MESSAGE_SYNC` **updates** and **sync step 2** (both can inject ops). It trial-applies the payload on a copy of the in-memory `Y.Doc`, computes the changed `[start, oldEnd)` span for each `Y.Text` via longest common prefix/suffix, and compares that span to locks decoded from **pre-update** Yjs relative positions. Unauthorized **text** payloads, non-owner **deletes**, and non-owner **rename/move** of a whole-file-locked path (including parent folders) are not applied and are not broadcast.

Explorer rename/delete cannot be cancelled by VS Code (`onWillRenameFiles` / `onWillDeleteFiles` only delay the gesture). While protection is on, the extension **does not write path/delete metadata into Yjs itself**. It asks the server (`fs-op`). The server applies `renameEntry` / `deleteEntry` on the room document only after the lock check. If the operation is rejected, the originator restores the previous local path or file bytes from the shared Yjs snapshot. Peers never see a rejected update.

Honest VS Code clients also refuse to write Yjs when the local editor change intersects a lock they do not own, and they revert the buffer. That keeps the originator’s `Y.Doc` clean. Server rejection is still the authority for shared state: a client that bypasses the editor (or a test that inserts into `Y.Text` directly) cannot make other collaborators accept the edit.

### Identities

The server assigns `ownerId` (`own-…`) per WebSocket. Acquire, release, renew, and enforcement use that id. Awareness display names are UI labels only. Two collaborators named Bob receive different owner ids; one cannot release or edit through the other’s lock.

This is **collaborative coordination**, not authentication. Any connected client can enable or disable protection. Milestone 6 is required before treating locks as access control.

### Lock protocol (`MESSAGE_LOCK = 4`)

Lock frames are JSON after a y-websocket-style varuint type. y-websocket ignores unknown types, so the extension wraps `provider.ws.onmessage` and re-hooks on reconnect.

| Message | Direction | Role |
| --- | --- | --- |
| `hello` | server → client | `ownerId`, `leaseMs` (45s), `renewMs` (15s) |
| `state` | server → all | `protectionEnabled`, current locks, server `now` |
| `enable` / `disable` | client → server | session-wide switch; disable releases every lock |
| `acquire` | client → server | file or range; server replies `result` with the same `requestId` |
| `release` | client → server | owner only |
| `renew` | client → server | extends `expiresAt` for locks this owner still holds |
| `fs-op` / `fs-result` | client ⇄ server | rename or delete while protection is on; server mutates the manifest |
| `rejected-update` | server → originator | unauthorized Yjs write was dropped |

Lock records are **ephemeral and in-memory**. They are not PostgreSQL rows. A server restart restores Yjs text from BYTEA and starts with protection **off** and no locks. Rejoining clients receive the current `hello` + `state`.

### Whole-file and range behavior

| | Whole-file | Range |
| --- | --- | --- |
| Target | Stable file id (`f-…` in project sessions, `"content"` in file sessions) | Same file id plus Yjs relative start/end |
| Conflict | Any other lock on that file | Overlapping range, or another collaborator’s file lock |
| Owner | Edit, rename, move, delete, unlock | Edit the range and the rest of the file; rename/move; unlock |
| Others | Read/open only. Edit, rename, move, and delete are blocked | Edit outside `[start, end)`. Rename/move allowed. Delete blocked |
| Rename / move | Owner only. The lock stays on the same `fileId` | Allowed. The lock stays on the same `fileId` |
| Parent folder | Non-owner cannot rename, move, or delete a folder that contains this lock | Non-owner cannot delete a folder that contains this lock |

**Boundary semantics** are half-open `[start, end)`:

- Insertion at the lock start is blocked.
- Insertion at the lock end is allowed.
- A delete/replace that overlaps the range is blocked.
- Lock Selected Lines expands the VS Code selection to full lines before encoding relative positions.

Insertions **before** a protected range move the range with the text because locks store Yjs relative positions, not raw offsets.

### Lease, disconnect, and cleanup

Locks last **45 seconds** and the owner renews every **15 seconds** while connected. The room ticks expiration once a second. Disconnect **immediately** releases that socket’s locks (lease is the backup if `close` never fires). Disabling protected mode releases everything and notifies collaborators. Deleting a locked file (owner only) drops locks for that id.

### UI

- Status bar shows a lock icon while protection is on.
- The **Locks** sidebar lists on/off state and each lock’s path, owner, kind, and remaining lease.
- Protected ranges use collaborator-colored decorations (not labels inserted into the document).
- Blocked edits show a short status-bar message; commands do not spam toasts.
- Remote cursors and selections are unchanged.
- Lock commands that run while protection is off explain why and offer **Enable Protected Editing**.

### What is genuinely enforced vs advisory

| Enforced by the server (shared state) | Client-only (UX) |
| --- | --- |
| Rejecting unauthorized `Y.Text` inserts/deletes/replaces against file and range locks | Editor revert and disabled-feeling typing |
| Rejecting non-owner whole-file rename, move, and delete (including parent folders) | Explorer rollback to the authoritative path/bytes |
| Rejecting non-owner delete of a file that holds a range lock | Decorations, status bar, Locks view |
| Applying allowed rename/delete on the room `Y.Doc` (`fs-op`) | Warning when a blocked Explorer gesture is reverted |
| Atomic first-writer-wins acquire vs `fs-op` on one Node event loop | Command palette copy |

Not claimed as security-grade access control: any client can enable/disable protection; owner ids last only for the connection; a client that already applied unauthorized ops locally may diverge until it rejoins with a fresh `Y.Doc`.

**Conservative span approximation.** One Yjs update can encode several edits. The checker uses a single prefix/suffix span per file. A batched update that mixes a locked-region change with an outside change is rejected as a whole. That is safer than broadcasting the locked portion.

### Local testing (protected editing GUI)

Do **not** treat these steps as already passed. Confirm them yourself.

1. `npm run db:up` then `npm run start:server`.
2. `npm run dev:hosts` — Workspace A (Roshan) and Workspace B (Bob).
3. In A: **CodeSync: Start Project Collaboration**. In B: **Join Project Collaboration** with that ID and invitation; A approves B.
4. Edit freely. Unrestricted Yjs should still work; protection is off.
5. Either window: **CodeSync: Enable Protected Editing**. Both Locks views should show it on. Status bar grows a lock icon.
6. Roshan, with `src/main.ts` focused: **CodeSync: Lock Current File**. Bob should see the lock and a file highlight.
7. Bob types in `src/main.ts`. The edit should revert; Roshan must not receive it. Status bar: locked by Roshan.
8. Bob edits `src/utils.ts`. Roshan should see that change.
9. Roshan: **CodeSync: Unlock My File**. Bob can edit `src/main.ts` again.
10. Roshan selects a few lines in `src/main.ts`: **CodeSync: Lock Selected Lines**. Bob cannot modify that range and can edit another range in the same file.
11. Bob selects an overlapping range and runs **Lock Selected Lines**. He should get a conflict, not a second lock.
12. Close Roshan’s window (or Leave). After disconnect, Bob’s Locks view should drop Roshan’s locks.
13. Leave and rejoin from Bob. He should receive the current protection flag and remaining locks.
14. Create `src/lockTest.ts` (or use `src/main.ts`). Roshan: **Lock Current File**.
15. Bob tries to **rename** it in the Explorer. He should see a warning. **Both** windows must still show the original name. No extra renamed copy.
16. Bob tries to **delete** it. Both windows still show the file with its original contents.
17. Roshan unlocks. Bob renames it; both windows show the new name. Bob deletes it; both windows remove it.
18. **CodeSync: Disable Protected Editing**. Locks clear. Unrestricted collaboration returns.

Single-file sessions (`shared.txt`) support the same lock commands; the lock target id is the shared `content` text.

Automated coverage for enable/disable, file and range acquire, overlap, unauthorized rejection against the live WebSocket server, authorized acceptance, adjacent ranges, simultaneous acquire, renew/expire, disconnect, reconnect, same-name collaborators, rename, delete, multi-file isolation, server restart, awareness, and PostgreSQL (text persists, locks do not) lives in `tests/locks.test.ts`, `apps/sync-server/src/lockManager.test.ts`, and `packages/shared/src/locks.test.ts`. Isolated lock-manager tests are not the enforcement proof; the WebSocket suite is.

---

## Milestone 5.5 Architecture

Joining a project session is no longer an implicit import into the folder that happens to be open.

```text
Host (Roshan)          Joiner (Bob)
local ~/Website   -->  Y.Doc room  -->  virtual codesync://cs-…/   (default)
                       PostgreSQL       or empty-folder checkout
                                        or reviewed existing-folder sync
                                        or snapshot export (no live sync)
```

**Invariant:** joining never modifies existing local project files unless the user picks a local mode and authorizes the writes.

### Host vs joiner

| Role | Filesystem |
| --- | --- |
| Host (Start Project Collaboration) | Stays in the opened folder. Eligible files are published. Local edits and authorized remote edits write that folder. |
| Joiner, virtual (default) | A `codesync://<session-id>/` workspace folder. Backed only by the shared Y.Doc. The previously open disk folder is not used as storage. |
| Joiner, local copy | Files are written only into a new **empty** folder, then that copy live-syncs. Accepted remote CRDT updates are written to those `file://` paths automatically (no Cmd+S). |
| Joiner, existing folder | Compare, preview, per-conflict keep-local vs use-shared (backed up). Local-only files stay and are not published. |
| Export | Snapshot to an empty folder. No `ProjectWorkspace` is attached. Live sync requires an explicit later checkout or start. |

Canceling any join dialog disconnects and leaves local files unchanged.

### Virtual filesystem

URI: `codesync://<session-id>/src/main.ts` (scheme `codesync`, authority = session ID, POSIX path).

The provider implements `stat`, `readDirectory`, `readFile`, `writeFile`, `createDirectory`, `delete`, `rename`, `watch`, and `onDidChangeFile`. Writes go into the existing Yjs file IDs (`upsertFile` / `syncYTextToString`), not a second store. Explorer rename/delete while protection is on still uses server `fs-op` (Milestone 5).

The Yjs room still synchronizes the whole document on join. Virtual mode avoids **disk** materialization; it is not byte-range lazy loading of the CRDT. File contents are read from Y.Text when a virtual file is opened.

Adding a `codesync://` folder **or** a Create Local Copy / Sync Existing Folder `file://` root to a single-folder window turns it into a multi-root workspace and **reloads the extension**. Before that folder add, CodeSync persists non-secret join metadata (`sessionId`, `serverUrl`, `displayName`, `joinMode`, checkout `rootUri`, keep-local paths) in extension `globalState`. After reactivation it reconnects the Y.Doc, rebinds the recorded folder (not Bob’s unrelated project), and resumes awareness, locks, and automatic disk persist. Checkout restore does **not** re-download over files already on disk. Virtual reconnect still stats the root as an empty directory until Yjs binds. Leave clears resume metadata. Extension shutdown does **not** clear it, so reload can restore the session. Leave removes the virtual folder but keeps a local checkout folder on disk.

### Transfer limits

Checkout and export refuse projects with more than 2,000 text files or 32 MB of text and recommend the virtual workspace. Individual files remain capped at 512 KB. `.git`, `node_modules`, `.env`, binaries, symlinks, and `.codesync-backup` stay excluded.

### Local testing (safe join GUI)

Do **not** treat these steps as already passed. Confirm them yourself.

1. `npm run db:up` then `npm run start:server`.
2. `npm run dev:hosts` — Workspace A (Website/Roshan) and Workspace B (Calculator/Bob). Note Bob’s `src/main.ts`.
3. A: **Start Project Collaboration**.
4. B: **Join Project Collaboration** → paste the ID and invitation → A approves → **Open Virtual Workspace**.
5. VS Code may briefly show an untitled multi-root workspace. After it settles, the `CodeSync cs-…` folder must list Roshan’s `src/main.ts`, `src/utils.ts`, and other shared files — not an empty tree. Bob’s original `src/main.ts` on disk must be unchanged.
6. Bob edits the virtual `src/main.ts`. Roshan’s local Website file updates. Calculator is still unchanged.
7. B: **Leave Project Collaboration**. Calculator is still unchanged.
8. B rejoins virtually. Shared edits are present. Calculator is still unchanged.
9. **Export Shared Project** to a new empty folder. Contents match the shared snapshot. Calculator is unchanged. Editing the export does not update Roshan.
10. **Join** again → **Create Local Copy** into another empty folder. VS Code may reload into a multi-root window (`workspace-b` + `CodeSync copy`). After it settles, Collaborators must show Bob as connected (not “No active session”), **Copy Project Session ID** must succeed, and edits live-sync with Roshan. Calculator is unchanged. Open the checkout in a **separate** regular VS Code window. Roshan edits `src/main.ts`. Bob’s CodeSync editor updates, and the separate window’s on-disk file updates **without** Bob pressing Cmd+S. Repeat for **Sync Existing Folder**. **Open Virtual Workspace** must still leave Calculator (and any other local folder) untouched. **Export Shared Project** remains a static snapshot. **Leave** then **Join** again must work.
11. Protected editing: lock a virtual file; the other user cannot edit/rename/delete it.
12. Cancel a join after entering the ID: no disk writes.
13. Sync Existing Folder against a folder that already has files: keep-local leaves those bytes in place and does not publish them.

---

## Milestone 6.1 — Cloud deployment readiness

Phase 6.1 prepares the **existing** Node.js WebSocket server and PostgreSQL store for a managed host. It does **not** add authentication, publish a VSIX, or create cloud resources. Local `ws://127.0.0.1:1234` development is unchanged.

**This server is not safe for public access.** Treat any deployment as a private, firewalled experiment until Phase 6.2.

### Environment variables

| Variable | Development default | Production |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` |
| `HOST` | `127.0.0.1` | `0.0.0.0` (container / PaaS bind) |
| `PORT` | `1234` | Platform port, or `1234` |
| `DATABASE_URL` | Required by the CLI | Required. Prefer `sslmode=require` on managed Postgres |
| `PUBLIC_WS_URL` | optional `ws://127.0.0.1:1234` | **Required in practice:** `wss://your-host`. Plain `ws://` is rejected unless the host is loopback |
| `LOG_LEVEL` | `info` | `info` |
| `CODESYNC_DB_CONNECT_RETRIES` | `3` | `8` |
| `CODESYNC_DB_CONNECT_RETRY_MS` | `500` | `500` |

Copy `.env.example` to `.env` for local use. Do not commit `.env`. Do not put production passwords in the repository or in Compose files that you publish.

Startup fails closed if `DATABASE_URL` is missing, `PORT` is invalid, or production `PUBLIC_WS_URL` is a non-loopback `ws://` URL.

### TLS and reverse proxies

The Node process still speaks **plain HTTP and `ws://` on its listen port**. Terminate TLS at a reverse proxy, load balancer, or managed HTTPS service:

1. Proxy `https://sync.example.com` and WebSocket upgrades to `http://127.0.0.1:1234` (or the container port).
2. Set `PUBLIC_WS_URL=wss://sync.example.com`.
3. In VS Code: **Settings → CodeSync: Server Url** = `wss://sync.example.com` (`https://` is accepted and stored as `wss://`).

The upgrade handler only needs the session ID path (`/cs-…`). It does not read `X-Forwarded-*` headers.

### Database migrations

SQL files in `apps/sync-server/migrations/` are applied in name order on every successful PostgreSQL connect (`001_create_sessions.sql`, `002_session_kind.sql`, `003_access_control.sql`). They are idempotent (`IF NOT EXISTS` / compatible `ALTER`). `npm run db:migrate` is the same path without leaving the server running. Add new numbered files; never rewrite applied production files in place. Invitation **plaintext is never stored**; only a SHA-256 hash and participant public keys are persisted.

### Container and provider start

```bash
# Local Postgres only (unchanged)
npm run db:up
npm run start:server

# Optional: Postgres + sync-server containers (binds 127.0.0.1:1234)
npm run start:stack

# PaaS / VM: set secrets in the host, then
npm ci
NODE_ENV=production HOST=0.0.0.0 PORT=$PORT DATABASE_URL=... PUBLIC_WS_URL=wss://... npm run start:server
```

The `Dockerfile` runs `npx tsx apps/sync-server/src/cli.ts` as user `node`, exposes `1234`, and health-checks `/ready`. Managed Node hosts can use the same start command without Docker.

**Graceful shutdown:** `SIGINT` / `SIGTERM` persist in-memory rooms, close WebSockets, then exit. Database connect retries cover slow Postgres boots.

Logs include bind address, advertised URL, room IDs, and client counts. They do **not** print `DATABASE_URL`, file contents, or `content_preview`.

### Configure the VS Code extension

| Environment | `codesync.serverUrl` |
| --- | --- |
| Local fixtures / `npm run dev:hosts` | `ws://127.0.0.1:1234` (already set) |
| Hosted TLS | `wss://sync.example.com` |

Restart the extension host after changing the setting. Join/start then uses that URL. Invalid URLs (credentials, query strings, `file:`) are rejected with an error instead of connecting to localhost silently.

### Recommended low-cost hosts (estimates, not a purchase)

Do not create these resources from this repository. Approximate public list prices as of 2026; confirm current pricing before buying.

| Option | Role | Rough monthly cost |
| --- | --- | --- |
| [Render](https://render.com) Starter web service + Starter Postgres | Node + DB | ~$7 + ~$7 |
| [Railway](https://railway.app) Hobby | Node + plugin Postgres | usage-based, often ~$5–15 |
| [Fly.io](https://fly.io) shared VM + [Neon](https://neon.tech) or [Supabase](https://supabase.com) Postgres | split compute/DB | Fly ~$5–10; Neon/Supabase have free/launch tiers |
| A single $5–6 VPS (Hetzner, DigitalOcean) + Caddy | you terminate TLS | ~$5–6 + domain |

Prefer a provider that terminates HTTPS and WebSocket upgrades for you. Keep PostgreSQL **not** reachable from the public internet.

### Host-approved participant access

Joining requires **both** a valid invitation and explicit host approval. Default is deny: Yjs, file trees, awareness, locks, and project metadata are not sent until both succeed.

| Piece | Behavior |
| --- | --- |
| Device identity | Ed25519 key pair. Participant id and fingerprint are derived from the public key. The private key is stored in VS Code SecretStorage (`codesync.deviceIdentity.v1`). Display names are labels only. |
| Invitation | `inv-` + 64 hex. Stored as SHA-256. Host copies/rotates it. Rotation invalidates the old token, disconnects pending joiners, and does **not** silently keep unapproved access. Approved devices stay approved but need the new token to reconnect. The host reconnects by proving the host key (no invite). |
| Authentication | Fresh per-socket nonce, signed `CODESYNC-ACCESS-v1` payload, one-time use, ~120s TTL. Participant id cannot be spoofed: it is computed from the verified public key. |
| Host | The first successfully signed hello on a session with no persisted host. Not inferred from a display name or a client-supplied role. |
| Approval | Host sees chosen name + fingerprint, then Approve or Deny. Approvals bind to that identity + session and persist across server restarts (`session_access` / `session_participants`). Pending stays pending (no data) until an authorized host approves. |
| Revoke | Host disconnects that identity and blocks reconnect even with the current invitation. The revoked client stops auto-reconnect, clears that session’s invitation cache, and shows **Access to this CodeSync session was revoked by the host.** (not a server-down error). Clean `codesync://` tabs close. If the joiner had a virtual workspace, that **window** reloads once so Explorer drops `CodeSync cs-…`; unsaved virtual buffers require confirmation first. Host and local folders are not reloaded or deleted. |

**Cryptographic device identity does not establish real-world human identity.** Anyone who can click through a prompt can pick the name “Roshan”. When confidentiality matters, the host must verify the person through a trusted channel (in person, a phone call, or another channel they already trust) and match the fingerprint they see.

This is local and free. There is no OAuth, third-party IdP, cloud login, or paid identity service.

Protocol tests that predate access control pass `accessControl: false`. Production and `npm run start:server` leave access control **on**.

### Remaining security gaps

| Area | Risk today |
| --- | --- |
| Human identity | Device keys are not people. Hosts must verify out of band when it matters |
| Transport | Local `ws://` is plaintext. Production **must** use `wss://` via a proxy; the Node process does not terminate TLS |
| Rate limiting | None on HTTP, upgrades, or Yjs messages |
| Payload limits | Awareness, lock, and access frames have size caps; **Yjs document updates are not size-capped on the server** (project files are capped at 512 KB **in the extension**) |
| Database credentials | `DATABASE_URL` is the secret. Compose’s `codesync/codesync` is for localhost only |
| Source confidentiality | `sessions.yjs_state` is the full CRDT; a leaked DB dump is the project. Invitation hashes and public keys are in `session_access` / `session_participants` |
| Session IDs | Still unguessable-ish (`cs-` + 8 hex). Guessing an unused ID creates an empty session with the guesser as host |

Keep the stack on loopback, a VPN, or a private network unless you terminate TLS and treat invitations as secrets. Do not publish the Postgres port.

### Local revocation UX check (not claimed passed)

1. Follow the virtual join steps so Bob is admitted and has at least one `codesync://` file open. Do **not** leave unsaved virtual edits.
2. Roshan: Collaborators → revoke Bob.
3. Bob’s window should disconnect immediately, then **reload on its own**. After reload, the `CodeSync cs-…` folder is gone and Calculator (or whatever local root was open) remains.
4. Bob should see **Access to this CodeSync session was revoked by the host.** — not “Is the server running?” Roshan’s window must not reload.
5. Repeat with an unsaved virtual file. Bob should get a confirmation explaining reload and Save As. **Keep Unsaved Tabs** must leave the dirty buffer, keep access revoked, and not reload. **Reload Window** uses VS Code’s native save/discard/cancel dialog; Cancel keeps the unsaved buffer and stays revoked.
6. Rejoin with the same device identity must fail. Device identity for other sessions is kept. Do not run Developer: Reload Window unless a dirty-tab confirmation was cancelled.

### Local regression after 6.1 (not claimed passed)

1. `cp .env.example .env` if needed, `npm run db:up`, `npm run start:server`.
2. `curl -s http://127.0.0.1:1234/health` and `/ready` should show `"database":"connected"` and must **not** list room names.
3. `npm run dev:hosts` and run a file-session edit both ways on `ws://127.0.0.1:1234`.
4. Stop the server with `Ctrl+C`; `/health` should fail. Restart and rejoin the same session ID (Postgres still up).
5. Set `codesync.serverUrl` to an invalid value (`file:///tmp`) and confirm Start/Join shows an error.
6. Restore `ws://127.0.0.1:1234`. Do **not** point the fixtures at a public host for this check.

---

## Known Limitations (Milestone 5.5)

- Binary files and files larger than 512 KB are not collaboratively merged. They may appear as omitted manifest entries.
- Empty folders are synced when created during a live session. Git cannot store empty fixture directories, so they are not in `fixtures/`.
- Symbolic links are skipped and never followed out of the workspace.
- After **Leave Project Collaboration**, local filesystem edits are not three-way merged back into the shared tree. A later **disk** rejoin only writes paths the user authorized. Virtual rejoin does not write local disk.
- Simultaneous folder operations can leave empty parent directories in the manifest until someone deletes them.
- Only the primary VS Code selection is published (multi-cursor extras are ignored).
- Awareness is not durable. A server restart briefly shows no remote collaborators until clients reconnect.
- Name labels are decoration overlays. They can overlap dense text and are not a separate UI widget.
- Display-name changes apply to awareness immediately but do not rewrite the assigned color until the client starts a new `Y.Doc` (leave and rejoin).
- The y-websocket protocol has no durable client ack. Originator-local edits can be lost if the server dies before PostgreSQL commits **and** the client then destroys its `Y.Doc`.
- After a persist failure, other clients do not receive the update until a later successful save. The in-memory room may be ahead of PostgreSQL until that retry.
- If PostgreSQL goes down after the server has already started, existing rooms keep serving in-memory state; new persists fail closed (no broadcast). New rooms cannot be restored.
- If two clients seed an empty **file** room at the exact same instant with different local files, Yjs will merge both inserts (possible duplication). Join sequentially after the first seed for predictable results.
- Shared text is written into the editor buffer. Host, Create Local Copy, and Sync Existing Folder sessions also write accepted remote text to `file://` disk automatically, including when the file is already open. Virtual joiners do not write disk. Export is a one-shot snapshot with no live persist. Local typing stays dirty until the user saves, unless a later accepted remote update is persisted (that persist writes the merged CRDT text).
- Virtual workspaces are not ordinary folders. TypeScript language service, Git, the integrated terminal, debugging, and many extensions expect `file://` paths and will not work the same way. Use Create Local Copy when you need those tools.
- The Yjs handshake still downloads the room snapshot into memory. Virtual join only skips writing that snapshot onto the joiner’s existing disk.
- Checkout and export require an empty destination. Occupied folders must use Sync Existing Folder (with review) or a different path.
- Keep-local conflict files are excluded from the session until the user later uses the shared version. They are not silently published.
- Adding a `codesync://` folder uses a multi-root workspace. Leave removes that virtual folder and does not delete other roots.
- Create Local Copy and Sync Existing Folder also add a workspace folder and can reload the extension. Resume metadata reconnects that recorded folder. Restore does not rewrite files already on disk. Unsynced local disk bytes that never entered Yjs can still be overwritten later by an accepted remote persist.
- There is no `@vscode/test-electron` extension-host suite; reload is covered by persist/restore unit and PostgreSQL join tests.
- Access control authenticates **devices**, not people. A stolen private key or a careless approval is full session access. Compose still binds Postgres **and** the optional sync-server port to localhost only.
- After a participant is revoked, CodeSync stops reconnecting, tombstones the virtual FS, and closes **clean** `codesync://` tabs. Removing a custom-scheme workspace folder often does **not** refresh Explorer, so the revoked joiner’s **window** reloads once via `workbench.action.reloadWindow` (host and disk-backed sessions do not). A one-shot `globalState` flag prevents reload loops and restores nothing for that session. Unsaved virtual buffers skip auto-reload until the user confirms; VS Code’s native save dialog may still appear. Grok Build may probe `codesync://…/.vscode` during teardown; the provider stays registered and returns Unavailable instead of ENOPRO.
- Milestone 6.1 `wss://` and Docker are transport/ops. Host-approved access is local authorization, not a public-internet hardening suite (no rate limits, no TLS termination in Node).
- Protected editing is coordination among connected clients, not authenticated access control. Anyone in the session can enable or disable it.
- Display names are not lock identities. Owner ids are per connection; reconnecting creates a new id and does not keep previous locks.
- Locks are not written to PostgreSQL. A server restart clears protection and all locks; document text is restored as in Milestone 2/4.
- A Yjs update that changes several disjoint regions is checked as one prefix/suffix span per file. Mixing a locked-region edit with an outside edit in the same payload is rejected entirely.
- Clients that write Yjs without the editor gate (tests, custom sockets) keep extra ops locally when the server rejects them. Those replicas diverge until they open a new `Y.Doc` (Leave and rejoin). Honest VS Code clients do not write those ops.
- Relative positions can fail to decode if the locked text was deleted by the owner; the lock then covers nothing until it expires or is released.
- Range enforcement inspects `Y.Text` contents plus project entry delete/rename. It does not interpret arbitrary CRDT item metadata inside a Yjs update as a user-authored range.
- `onWillRenameFiles` / `onWillDeleteFiles` **cannot cancel** an Explorer gesture; they only delay it. CodeSync restores the authoritative path or file bytes afterward. There can be a brief flash of the rejected name.
- External tools (Finder, terminal `mv`/`rm`) do not fire `onWill*` events. CodeSync still handles `onDid*` by asking the server and rolling back, but a tool that keeps rewriting the disk can fight the restore.
- Clients that write path/delete metadata into Yjs themselves while protection is on (bypassing `fs-op`) have those updates rejected and can diverge until Leave/rejoin. The VS Code extension does not write those ops.

---

## Project Vision

CodeSync aims to make real-time collaborative programming as seamless as editing a shared document, while preserving the flexibility of local development environments.

By combining distributed synchronization, persistent cloud storage, and native editor integration, CodeSync seeks to provide a collaborative coding experience that continues even when individual developers disconnect.

**Code together. Stay in sync.**
