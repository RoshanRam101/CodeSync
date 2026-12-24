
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

**Technologies:** Node.js, TypeScript, WebSockets, Yjs

Responsibilities:

- Maintain shared collaborative document state
- Receive and distribute document updates
- Synchronize concurrent edits using CRDT operations
- Manage active collaboration sessions
- Track connected users and collaboration presence
- Restore document state after reconnects

### Persistence Layer

**Technologies:** PostgreSQL

Responsibilities:

- Store workspace and session metadata
- Persist shared document state and synchronization updates
- Maintain user and workspace relationships
- Support recovery after server restarts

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
- [ ] Implement server-side document persistence
- [ ] Restore document state after server restarts
- [ ] Support independent collaborator disconnections
- [ ] Synchronize returning clients without overwriting newer changes

### Phase 4 — Collaborative User Experience
- [ ] Display collaborator names and assigned colors
- [ ] Render remote cursors and selections
- [ ] Implement session creation and joining
- [ ] Display live connection and synchronization status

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

**Status: Milestone 1 complete (foundation and live editing)**

The repository now contains a working local prototype:

- TypeScript monorepo with a VS Code extension, Yjs WebSocket server, and shared libraries
- Real-time collaborative editing of one selected file
- Concurrent inserts/deletes that converge via Yjs CRDTs
- Host-independent sessions for as long as the local sync server stays running
- Automated unit and multi-client synchronization tests

Not in Milestone 1: PostgreSQL persistence, remote cursors, multi-file workspaces, protected editing, authentication, or cloud hosting.

---

## Repository Layout

```text
CodeSync/
├── apps/
│   ├── vscode-extension/   # VS Code client: commands, editor binding, status
│   └── sync-server/        # Host-independent Yjs WebSocket server
├── packages/
│   └── shared/             # Protocol constants, IDs, Yjs text helpers
├── tests/                  # Multi-client WebSocket integration tests
├── fixtures/               # Sample workspaces for two Extension Hosts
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

**Persistence in this milestone.** Rooms are kept in server memory even after every client disconnects. Restarting the server still loses document state. Durable storage is Milestone 2.

---

## Local Development

Requirements: Node.js 20+ and npm.

```bash
npm install
npm test
npm run build
npm run dev:server
```

The server listens on `ws://127.0.0.1:1234` and `http://127.0.0.1:1234/health`.

### Manual test with two editor windows

Cursor and Grok Build **cannot** run two Extension Development Host debug sessions at once. The `extensionHost` debugger reuses the current window and ignores `--user-data-dir`. Launch two **separate app processes** instead.

1. Confirm the sync server is running (`http://127.0.0.1:1234/health`). If it is not: `npm run start:server`.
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
9. In A: **CodeSync: Leave Collaboration Session**. Keep typing in B.
10. In A, join the same session ID again. A should catch up to B.

Do **not** start **Extension Host A (single, debugger)** and **Extension Host B (single, debugger)** together. Those configs are only for debugging one client at a time.

Fixture workspaces pre-set `codesync.displayName` to Roshan / Bob and `codesync.serverUrl` to `ws://127.0.0.1:1234`.

### Commands

| Command | Purpose |
| --- | --- |
| `CodeSync: Start Collaboration Session` | Create a session ID and share the current file |
| `CodeSync: Join Collaboration Session` | Join an existing session with the current file |
| `CodeSync: Leave Collaboration Session` | Disconnect this editor |
| `CodeSync: Copy Session ID` | Copy the active session ID |

---

## Known Limitations (Milestone 1)

- One shared document per session. Project-wide file trees are Milestone 4.
- Server state is in-memory only. A server restart empties all rooms.
- No remote cursor or selection decorations yet (Milestone 3).
- If two clients seed an empty room at the exact same instant with different local files, Yjs will merge both inserts (possible duplication). Join sequentially after the first seed for predictable results.
- Shared text is written into the editor buffer; saving to disk is still a normal VS Code save.
- The development server has no authentication. Do not expose it on a public network.

---

## Project Vision

CodeSync aims to make real-time collaborative programming as seamless as editing a shared document, while preserving the flexibility of local development environments.

By combining distributed synchronization, persistent cloud storage, and native editor integration, CodeSync seeks to provide a collaborative coding experience that continues even when individual developers disconnect.

**Code together. Stay in sync.**
