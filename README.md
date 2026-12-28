# CodeSync

**Real-Time, Host-Independent Collaborative Coding**

CodeSync is a VS Code–compatible editor extension that lets multiple developers edit the same files at the same time. Shared state lives on a **synchronization server** and in **PostgreSQL**, not on one person’s machine. Collaborators can disconnect, reconnect, and keep working without a Live Share–style host laptop staying online.

This repository is a **locally validated MVP**. It is not a publicly deployed production service, and it is not a drop-in replacement for Visual Studio Live Share.

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Yjs](https://img.shields.io/badge/Yjs-CRDT-6C63FF)](https://docs.yjs.dev/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![VS Code](https://img.shields.io/badge/VS%20Code-extension-007ACC?logo=visualstudiocode&logoColor=white)](https://code.visualstudio.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## Overview

Git is excellent for durable history. It is a poor live-editing protocol. Tools that tunnel one desktop session through another user’s editor go dark when that person closes their laptop.

CodeSync takes a different approach:

- Editors are **clients**. They never host the session.
- A Node.js WebSocket server holds the authoritative **Yjs** document for each session.
- PostgreSQL stores that CRDT so the room survives process restarts and collaborator disconnects.
- Access is **invitation + host approval**. Until both succeed, joiners receive no files, awareness, or metadata.

The **session host** is a participant role (the first authenticated device on a session, who approves others). The **synchronization host** is the server process. They are not the same thing.

---

## Key Features

| Feature | What is implemented |
| --- | --- |
| Real-time editing | Concurrent inserts and deletes merge with Yjs CRDTs over WebSockets. |
| Multi-file projects | Shared trees: create, rename, move, delete, and edit text files together. |
| Host-independent sessions | Work continues when any one editor disconnects. Session identity is `cs-…`, not a local path. |
| Persistence | PostgreSQL restores rooms after a server restart. |
| Awareness | Names, colors, remote carets, and selection highlights. Collaborators and Locks views in the activity bar. |
| Protected editing | Optional whole-file and range locks. Coordination among connected clients, not a substitute for access control. |
| Virtual workspaces | Default join is `codesync://<session-id>/` — the joiner’s existing disk is not used as storage. |
| Local checkout | Explicit copy into an **empty** folder, then live sync to that copy. |
| Existing-folder sync | Compare, preview, and per-conflict keep-local vs use-shared. No silent overwrite. |
| Snapshot export | One-shot dump to an empty folder without attaching live sync. |
| Secure invitations | `inv-…` tokens, hashed at rest. Rotation invalidates unused copies. |
| Device identity | Ed25519 keys in editor SecretStorage. Fingerprints are derived from the public key. |
| Host approval | Default deny until the session host approves that device. |
| Revocation | Revoked devices are disconnected, cannot reconnect, and the joiner’s virtual folder is torn down (window reload when needed). |
| Reconnection | Dropped sockets retry; approved devices rejoin without a second approval; blocked devices do not. |

---

## Architecture

```mermaid
flowchart LR
  subgraph Editors["Editor clients"]
    A["VS Code–compatible extension<br/>Host A"]
    B["VS Code–compatible extension<br/>Host B"]
  end

  subgraph Sync["Synchronization host"]
    WS["Node.js WebSocket server<br/>Yjs rooms · access control · locks"]
  end

  PG[("PostgreSQL 16<br/>CRDT snapshots · access records")]

  A -->|"Yjs, awareness, access frames"| WS
  B -->|"Yjs, awareness, access frames"| WS
  WS -->|"persist / restore"| PG
```

**Yjs.** Each session is a room. Clients exchange CRDT updates and awareness. The server is the durable replica, not a last-writer-wins store.

**Persistence.** `sessions.yjs_state` is the document. Access rows (`session_access` / `session_participants`) remember the host, invitation hash, approvals, and revocations across restarts.

**Authentication.** Every socket must answer a fresh nonce with an Ed25519 signature before it is a participant. Yjs, file trees, awareness, and locks are gated until the device is admitted.

**Who is “host”?** The first successfully signed hello on a session with no persisted host becomes the session host. Display names are labels only. The machine running PostgreSQL and the WebSocket server is the synchronization host; it does not need an editor open.

---

## Getting Started

**Prerequisites**

- Node.js **20+** (see `.nvmrc`)
- npm
- Docker (PostgreSQL 16)
- [Grok Build](https://cursor.com) or [Cursor](https://cursor.com) for `npm run dev:hosts` (or set `CODESYNC_EDITOR_BIN` to another VS Code–compatible binary)

### 1. Clone and install

```bash
git clone https://github.com/RoshanRam101/CodeSync.git
cd CodeSync
cp .env.example .env
npm install
```

`.env.example` uses localhost development values (`postgres://codesync:codesync@127.0.0.1:5432/codesync`). That password is for **loopback Docker only**. Do not reuse it on a public host.

### 2. Start PostgreSQL

```bash
npm run db:up
```

This runs `docker compose up -d postgres` and binds Postgres to `127.0.0.1:5432`.

### 3. Start the synchronization server

In a dedicated terminal:

```bash
npm run start:server
```

Migrations run when the server connects. `npm run db:migrate` applies the same migrations without serving WebSockets.

Confirm:

```bash
curl -s http://127.0.0.1:1234/health
curl -s http://127.0.0.1:1234/ready
```

Both should report a connected database. They must **not** list room names or document contents.

The client default is `ws://127.0.0.1:1234` (`codesync.serverUrl`).

Optional: `npm run start:stack` builds the server image and starts Postgres + the sync server via Compose profile `app`.

### 4. Launch two development editor hosts

Cursor/Grok Build cannot run two Extension Development Host debug sessions in one window. Use isolated processes:

```bash
npm run dev:hosts
```

That builds the extension and opens two **sample fixtures** included for local testing:

| Window | Fixture | Sample project | Example display name |
| --- | --- | --- | --- |
| A | `fixtures/workspace-a` | Website | Roshan |
| B | `fixtures/workspace-b` | Calculator | Bob |

**Roshan** and **Bob** are fixture labels (`codesync.displayName` in each sample workspace), not real identities and not required names. Use any display name in your own sessions.

Do **not** start **Extension Host A** and **Extension Host B** from Run and Debug at the same time.

### 5. Start a session, invite, approve, and edit

**Your own project**

1. Start PostgreSQL and the sync server as above.
2. Open the folder you want to share. The default `codesync.serverUrl` is `ws://127.0.0.1:1234`. Set `codesync.displayName` or you will be prompted when the session starts.
3. Command Palette → **CodeSync: Start Project Collaboration**. That command shares the currently opened folder. The session ID and invitation are copied.
4. On a second editor (another machine, or a second host from `npm run dev:hosts`): **CodeSync: Join Project Collaboration** → paste the ID and `inv-…` invitation → the session host must **Approve** the device fingerprint before any files are sent.
5. For a single open file instead of a folder: **CodeSync: Start Collaboration Session** / **Join Collaboration Session**.

**Fixture walkthrough (reproducible demo)**

File session:

1. In window A, open `shared.txt`.
2. Command Palette → **CodeSync: Start Collaboration Session**. The session ID and invitation are copied.
3. In window B, open `shared.txt` → **CodeSync: Join Collaboration Session** → paste the session ID and `inv-…` token.
4. Window A must **Approve** the joiner’s device fingerprint. Until then, B receives no document data.
5. Type in A; B updates. Type in B; A updates.

Project session (virtual workspace):

1. Window A: **CodeSync: Start Project Collaboration** from the Website fixture (`fixtures/workspace-a`).
2. Window B: **CodeSync: Join Project Collaboration** → ID + invitation → A approves → **Open Virtual Workspace**.
3. B sees a `CodeSync cs-…` folder with A’s shared tree. B’s local Calculator files on disk (`fixtures/workspace-b`) must not change.
4. Edit a virtual file in B; A’s local file updates.

The invitation is a secret. The session host should verify the fingerprint out of band when the project is confidential.

---

## Security Model

Joining requires **both** a valid invitation and explicit host approval. Default is deny.

| Piece | Behavior |
| --- | --- |
| Device identity | Ed25519 key pair. Participant id and fingerprint come from the public key. The private key stays in VS Code SecretStorage (`codesync.deviceIdentity.v1`). |
| Invitation | `inv-` + 64 hex, stored as SHA-256. Rotation invalidates the old token and disconnects pending joiners. Approved devices stay approved but need the new token to reconnect. The session host reconnects by proving the host key. |
| Authentication | Fresh per-socket nonce, signed `CODESYNC-ACCESS-v1` payload, one-time use, ~120s TTL. |
| Approval | The session host sees chosen name + fingerprint, then Approve or Deny. Bindings persist across server restarts. |
| Revoke | That device is disconnected and cannot reconnect. The client stops auto-reconnect, clears that session’s invitation, and (for virtual joins) reloads the window once to drop `codesync://`. Unsaved virtual buffers are not discarded without confirmation. |

**A device fingerprint is not a person.** Anyone can type the display name “Roshan”. When it matters, verify the human through a channel you already trust and match the fingerprint you see.

There is no OAuth, third-party identity provider, or paid auth service. This design has **not** had an independent security audit.

Local `ws://` is plaintext. A public deployment would need TLS termination (`wss://`) in a reverse proxy; the Node process does not terminate TLS. Keep Postgres off the public internet. Compose’s `codesync/codesync` credentials are localhost-only.

---

## Testing

```bash
npm test
npm run build
npm audit --omit=dev
```

| Command | What it does |
| --- | --- |
| `npm test` | Vitest: protocol, persistence, awareness, project, locks, join safety, access control, production config |
| `npm run build` | Typecheck `@codesync/shared` and the sync server; bundle the extension with esbuild |
| `npm audit --omit=dev` | Production dependency audit |
| `npm run typecheck` | Workspace TypeScript checks |
| `npm test:watch` | Vitest watch mode |

Some integration tests expect PostgreSQL at `127.0.0.1:5432` (start it with `npm run db:up`).

There is no `@vscode/test-electron` suite. Editor UI checks are manual (two-window walkthrough above).

---

## Project Structure

```text
CodeSync/
├── apps/
│   ├── vscode-extension/     # Editor client: commands, Yjs binding, virtual FS, access UI
│   └── sync-server/          # WebSocket server, rooms, PostgreSQL store, access control
│       └── migrations/       # SQL applied on connect
├── packages/
│   └── shared/               # Protocol, IDs, CRDT helpers, access crypto, project model
├── tests/                    # Cross-package Vitest integration tests
├── fixtures/                 # Sample Website (A) and Calculator (B) workspaces for local testing
├── scripts/                  # Isolated Extension Development Host launchers
├── docker-compose.yml        # PostgreSQL 16; optional `app` profile for the server image
├── Dockerfile                # Sync-server image
├── LICENSE                   # MIT
└── .env.example              # Environment template (no secrets)
```

npm workspaces: `codesync`, `@codesync/sync-server`, `@codesync/shared`.

---

## Current Limitations

CodeSync is a **local MVP**. Core collaboration, persistence, and host-approved access have automated tests; two-window editor flows have been exercised locally. That is not the same as a hardened public deployment.

**Not in this repository today**

- Public hosting, cross-device validation, and Marketplace / VSIX distribution
- GitHub Actions CI (hence no build badge)
- Version history / snapshot rewind
- Independent security audit
- Per-IP or per-connection rate limits on HTTP, WebSocket upgrades, or Yjs messages; TLS in-process; or size caps on **Yjs document updates** on the server. Oversized awareness, access, and lock frames are already rejected (payload bounds, not request-rate limiting)
- A browser IDE

**Product limits that still apply locally**

- Virtual workspaces are not ordinary folders. TypeScript, Git, the terminal, and many extensions expect `file://`. Use Create Local Copy when you need those tools.
- Binary files and text files over 512 KB are not merged collaboratively.
- The Yjs handshake still ships the whole room; virtual join only skips writing that snapshot onto the joiner’s existing disk.
- Protected editing coordinates connected clients. It is not authenticated access control (invitations and approval are).
- After revocation, VS Code may still probe `codesync://…/.vscode` while a folder is removed. The provider stays registered and returns unavailable rather than ENOPRO.

Do not expose the server on a public network without TLS, a private database, and treating invitations as secrets.

---

## Roadmap

Meaningful remaining release work:

1. Add GitHub Actions for `npm test` and `npm run build` (needed for honest CI badges).
2. Optional: publish a VSIX for testers (not Marketplace distribution).
3. Optional: document a private `wss://` deployment behind a TLS proxy — still not a public multi-tenant service.

Not planned in this pass: version history, OAuth, a hosted SaaS, or a browser IDE.

---

## Environment

| Variable | Development default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` rejects non-loopback `ws://` unless advertised as `wss://` |
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `1234` | HTTP + WebSocket |
| `DATABASE_URL` | localhost Compose URL | Required. The actual secret in production |
| `PUBLIC_WS_URL` | unset / `ws://127.0.0.1:1234` | Advertised URL for logs and clients behind TLS |
| `LOG_LEVEL` | `info` | |
| `CODESYNC_EDITOR_BIN` | auto-detect Cursor / Grok Build | Override for `npm run dev:hosts` |

Copy `.env.example` to `.env`. `.env` is gitignored.

---

## License

CodeSync is licensed under the [MIT License](LICENSE).

---

**Code together. Stay in sync.**
