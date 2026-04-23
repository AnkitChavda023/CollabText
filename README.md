# CollabText

CollabText is a full-stack application for collaborative plain-text documents.
Multiple users can edit shared text, work through network interruptions, and
converge on the same result.


## What is included

- A TypeScript RGA document model with stable element IDs and tombstones.
- A React and Vite browser app for accounts, documents, and sharing.
- A Node.js HTTP and WebSocket relay with document access checks.
- PostgreSQL persistence for users, sessions, memberships, and operations.
- IndexedDB storage for local operations and offline editing.
- Per-replica version summaries for incremental reconnect synchronization.
- Tests for CRDT behavior, offline storage, message validation, three-client
  delivery, and reconnects.

## Run locally

Requirements: Node.js 22+, pnpm 12, and Docker Desktop.

From the repository root in PowerShell:

```powershell
Copy-Item .env.example .env
```

Replace the example password in `.env` with a private local value, then run:

```powershell
docker compose up -d postgres
pnpm install
pnpm db:migrate
```

Run the relay and web app in separate terminals:

```powershell
pnpm dev:server
```

```powershell
pnpm dev:web
```

The browser app is available at `http://127.0.0.1:5173/`.

## Checks

```powershell
pnpm test
pnpm typecheck
pnpm build:web
pnpm measure
```

The measurement command reports synchronization response bytes and serialized
CRDT metadata growth for a repeatable insert/delete workload.

## Documentation

- [Project overview](docs/PROJECT_OVERVIEW.md)
- [WebSocket protocol test guide](docs/PROTOCOL_TEST_GUIDE.md)