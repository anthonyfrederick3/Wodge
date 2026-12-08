# Chat

A secure Matrix-based collaboration app for web (PWA) and desktop (Tauri):
end-to-end-encrypted chat, plus collaborative boards (Excalidraw + Penpot) and an
embedded git forge (Forgejo), all behind one typed contract with three
interchangeable data layers. iOS/Android are a planned milestone — the Tauri
project is desktop-only today.

**Architecture overview: [`docs/architecture/`](docs/architecture/README.md)** —
how the system is built and why (one contract, three data layers; E2EE + the
IL‑4 data-at-rest posture; the frontend, native, and testing/CI layers).

See `docs/superpowers/specs/2026-06-25-matrix-client-design.md` for the original
design.

## Quickstart

```sh
nvm use            # Node 22+
npm install
npm run dev:all    # up EVERYTHING in one line: the backend stack + the frontend
npm run dev        # ...or just the Vite frontend (http://localhost:5173)
npm test           # Vitest, run-once
npm run typecheck  # tsc --noEmit
npm run lint       # ESLint with --max-warnings=0
```
./scripts/matrix-dev.sh && npm run dev:all
`npm run dev:all` runs `dev-up` (brings the backend tiers up, detached — docker:
Synapse/Forgejo/Postgres, plus the jam-sync and forge relays) and then `vite`. It
needs Docker running; stop the backends afterward with `npm run dev:down`. See
[Boards, design & git](#boards-design--git--the-backend-tiers) for what the tiers
are.

## Dev against a local Matrix homeserver

The client's default config points at a local Synapse (`http://localhost:8008`),
and we ship a Synapse-in-Docker setup for development against your own data.

Requirements: Docker (Desktop or compatible).

```sh
# First run: generates Synapse config, enables registration (dev only),
# starts the container, auto-creates an admin/admin user, and seeds three
# starter rooms (general, random, ops) so the room list isn't empty.
# Subsequent runs just start the container.
./scripts/matrix-dev.sh
```

Then sign in at <http://localhost:5173>:

- Server URL: `http://localhost:8008`
- Username: `admin`
- Password: `admin`

(Just the localpart for the username — Matrix's `m.id.user` identifier
resolves against whatever homeserver you pointed at. No `@user:domain`
typing required.)

Create additional users or rooms any time:

```sh
./scripts/matrix-dev.sh register alice mypassword                  # regular user
./scripts/matrix-dev.sh register-admin bob otherpassword           # admin user
./scripts/matrix-dev.sh create-room admin admin engineering        # public room
./scripts/matrix-dev.sh create-room admin admin secrets "" private_chat
```

### Boards, design & git — the backend tiers

Beyond chat, three features each run behind their own backend the app proxies to
(deliberately — independently deployable/revocable tiers):

| Feature             | Backend                    | Runtime flag          |
| ------------------- | -------------------------- | --------------------- |
| Boards (Excalidraw) | `jam-sync` relay (`:8787`) | `boardServiceUserId`  |
| Git (Forgejo)       | `forge-gateway` (`:8790`)  | `forgeEnabled: true`  |
| Design (Penpot)     | `design-gateway` + Penpot  | `designServiceUserId` |

**`dev-up` brings the core stack up in one command** — the docker containers
(Synapse, jam-postgres, Forgejo) plus the jam-sync and forge-gateway relays, all
detached so they outlive your shell:

```sh
scripts/dev-up.sh     # up: docker + jam-sync + forge-gateway (idempotent)
scripts/dev-down.sh   # down: the relays (add --all to stop docker too)
```

First time only, the jam relay needs its Matrix service account created:

```sh
./scripts/matrix-dev.sh jam-sync-setup   # service account + jam-sync/.env.dev
```

Turn each tier on with the flag above in your runtime config (`public/config.json`
in dev; see `deploy/config.example.json`). Vite proxies `/jam-sync`, `/forge`, and
`/design-assets` to the backends, mirroring nginx in production; without a tier's
backend up, that one feature errors clearly while everything else works. The
**design/Penpot** tier is heavier (its own Penpot deployment + gateway) and isn't
part of `dev-up` — see `deploy/README.md`, which also covers production sequencing
(for boards: service account first, relay second, enable last).

Other commands:

```sh
./scripts/matrix-dev.sh stop      # stop Synapse
./scripts/matrix-dev.sh logs      # tail logs
./scripts/matrix-dev.sh reset     # wipe ./synapse-data and stop
./scripts/matrix-dev.sh help
```

Data persists in `./synapse-data/` (gitignored). Delete it (or use
`reset`) to start fresh.

## Status

Well past MVP. Built and tested (~3,200 tests): password + SSO-ready auth;
end-to-end-encrypted messaging with key backup, cross-signing, and a recovery
passphrase; spaces / subspaces / DMs; reactions / edits / redactions; moderation
and a server-admin console; cross-room search (incl. a client-side E2EE index); an
org/categorized sidebar; collaborative boards (jam/Excalidraw + design/Penpot);
and an embedded git forge (Forgejo) under the Activity surface. The contract and
DTOs live in `packages/contracts`.

See `docs/superpowers/specs/` and `docs/ROADMAP.md` for the design, milestone
history, and what's next (inline media/attachments, notifications, mobile
packaging).
