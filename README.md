# AstroNote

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
npm run dev:certs  # ONE-TIME per machine: trust a local CA + issue a dev HTTPS cert (prompts for your password)
# up EVERYTHING from a fresh clone — provision + start Synapse (admin/admin +
# seed rooms), then the backend tiers, relays, and frontend (dev-up self-heals a
# bare checkout). Idempotent; once set up, `npm run dev:all` on its own is enough.
./scripts/matrix-dev.sh && npm run dev:all
#                    then open  https://app.localtest.me:5173   (NOT localhost — see Local HTTPS below)
```

Everyday commands:

```sh
npm run dev        # just the Vite frontend (serves HTTPS once the cert exists)
npm run dev:down   # stop the detached backend relays (dev-down.sh --all stops docker too)
npm test           # Vitest, run-once
npm run typecheck  # tsc --noEmit
npm run lint       # ESLint with --max-warnings=0
```

`npm run dev:all` runs `dev-up` (the backend tiers, detached — docker:
Synapse/Forgejo/Postgres, plus the jam-sync and forge relays) and then `vite`; it
needs Docker running.

> **Open `https://app.localtest.me:5173`, not `localhost:5173`.** The git forge runs
> on its own origin (`forge.localtest.me:8790`) for security isolation, so the app
> must be its **same-site sibling over HTTPS**. `*.localtest.me` resolves to
> `127.0.0.1`; `npm run dev:certs` makes it a trusted secure context (required for
> E2EE/crypto anyway). See [Local HTTPS](#local-https) and
> [the backend tiers](#boards-design--git--the-backend-tiers).

## Local HTTPS

The git forge is served from its **own origin** (`forge.localtest.me:8790`) so a
Forgejo compromise is contained by the browser's same-origin policy — it can't
reach the app origin's E2EE keys or Matrix session. For that to hold in dev, the
app runs at a **same-site sibling** origin (`app.localtest.me:5173`) over **HTTPS**:

- `*.localtest.me` is real DNS that resolves to `127.0.0.1`; `app.` and `forge.`
  are **same-site** (so the forge's `SameSite=Lax` ticket cookie reaches the
  embedded iframe) but **different origins** (so a forge XSS is contained).
- HTTPS makes it a **secure context**, which the browser requires for
  `crypto.subtle` (E2EE) and `crypto.randomUUID` — over plain `http://app.localtest.me`
  login, messaging, and boards would all break.

```sh
npm run dev:certs   # installs mkcert if needed, trusts a local CA, writes dev-certs/cert.pem
```

Idempotent; re-run it if you clear `dev-certs/` (gitignored). Until the cert exists,
vite + the gateway fall back to HTTP (so the app still boots, just without the
forge). **Production needs none of this** — real certificates cover HTTPS, and the
same code serves `forge.your-domain` fully isolated.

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

Then sign in at <https://app.localtest.me:5173>:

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

| Feature             | Backend                      | Runtime flag          |
| ------------------- | ---------------------------- | --------------------- |
| Boards (Excalidraw) | `jam-sync` relay (`:8787`)   | `boardServiceUserId`  |
| Git (Forgejo)       | `forge-gateway` (own origin) | `forgeOrigin`         |
| Design (Penpot)     | `design-gateway` + Penpot    | `designServiceUserId` |

**`dev-up` brings the core stack up in one command** — the docker containers
(Synapse, jam-postgres, Forgejo) plus the jam-sync and forge-gateway relays, all
detached so they outlive your shell. On a fresh clone it also **self-heals**:
it installs the standalone relays' dependencies, builds the libraries they
consume (`board-identity`, `acl-bridge`), and provisions the jam-sync Matrix
service account on first run — every step guarded, so a warm tree is a no-op:

```sh
scripts/dev-up.sh     # up: docker + jam-sync + forge-gateway (idempotent, self-healing)
scripts/dev-down.sh   # down: the relays (add --all to stop docker too)
```

The jam relay authenticates with a Matrix service account; `dev-up` creates it
automatically, but you can (re-)provision it by hand:

```sh
./scripts/matrix-dev.sh jam-sync-setup   # service account + jam-sync/.env.dev
```

Turn each tier on with the flag above in your runtime config (`public/config.json`
in dev; see `deploy/config.example.json`). Vite proxies `/jam-sync` and
`/design-assets` to their backends, mirroring nginx in production; the **git forge
is different** — it's served from its own origin (`forgeOrigin`), not a proxied
path, for isolation (see [Local HTTPS](#local-https)). Without a tier's backend up,
that one feature errors clearly while everything else works. The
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
