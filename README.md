# Airlock

Airlock is a web app for three things: an encrypted vault for passwords, notes
and keys; encrypted file storage and transfer with Zstandard compression; and
end-to-end encrypted messaging. The front end is Astro with the Astro UXDS
design system. The back end is one Rust binary. The storage side follows
OpenBao's design (an encrypting barrier, key shares, seal and unseal, a
versioned key/value store, an audit log). The messaging side follows Wire's
(per-device keys, prekeys, Double Ratchet, client-side fan-out to every
device). It is built from scratch; it does not wrap an existing product.

Everything is encrypted in the browser before it is sent. The server stores
ciphertext and encrypts that again at rest.

Requirements and architecture: https://claude.ai/artifact/92jWK4SF27KvqXTyLZteUc

## Quick start

You need Rust (1.85 or newer) and Node 20 or newer.

```bash
cd web && npm install && npm run build
```

```bash
cargo build --release
```

```bash
AIRLOCK_DEV=1 ./target/release/airlock-server
```

Run the last two from the project root, then open http://localhost:8787 and
create an account. `scripts/dev.sh` does all three steps.

To try messaging with two accounts on one machine, open the second one at
http://127.0.0.1:8787. The browser treats it as a different site, so it gets
its own storage.

### Development mode and production

With `AIRLOCK_DEV=1` the server creates its root key on first start, keeps a
single unseal key in `data/dev-unseal.json`, and unseals itself on every
start. That is convenient and not safe: anyone who can read the data folder
can read the key. Rate limits are also relaxed. Do not keep real secrets on a
server in development mode.

Without it the server starts with no key. The first visit in a browser shows a
setup screen:

1. Choose how the key is split: one key, 3 shares with 2 needed, or 5 shares
   with 3 needed.
2. Store the shares and the operator token. They are shown once.
3. Unseal. The server can now serve accounts.

After a restart the server is sealed again and stays sealed until enough
shares are entered in the browser. The operator token is used in Settings to
seal the server or rotate its encryption key.

Serve it over HTTPS in production. The browser crypto APIs the app relies on
only work on HTTPS or localhost.

## Configuration

Set with environment variables.

| Variable                  | Default          | Meaning                                             |
|---------------------------|------------------|-----------------------------------------------------|
| `AIRLOCK_ADDR`            | `127.0.0.1:8787` | Listen address                                      |
| `AIRLOCK_DATA`            | `./data`         | Database and chunk directory                        |
| `AIRLOCK_WEB`             | `./web/dist`     | Built front end to serve                            |
| `AIRLOCK_DEV`             | off              | Initialise and unseal automatically (never in prod) |
| `AIRLOCK_MAX_CHUNK_MB`    | `16`             | Largest accepted file chunk                         |
| `AIRLOCK_TOKEN_TTL_HOURS` | `336`            | Lifetime of a sign-in token                         |
| `AIRLOCK_FSYNC`           | on               | Flush each chunk to disk before acknowledging it    |
| `AIRLOCK_TRANSFER_DAYS`   | `30`             | How long a sent file or share link stays available  |

Flags accept `1`, `true`, `yes` or `on`.

## Docker

```bash
docker compose -f deploy/docker-compose.yml up --build
```

The image runs without development mode, so the first visit shows the setup
screen. Data lives in the `airlock-data` volume. Put a TLS-terminating proxy
in front of port 8787.

## Tests

```bash
cargo test
```

```bash
cd web && npm test
```

```bash
cd web && npm run typecheck
```

`cargo test` drives the real API router in-process. `npm test` runs the crypto
and ratchet unit tests, then end-to-end tests that start the server binary and
act as several browsers. Build the server first; the tests use
`target/release/airlock-server` and fall back to the debug build.

## Working on the front end

```bash
cd web && npm run dev
```

The Astro dev server proxies `/v1` (including the WebSocket) to a server on
`127.0.0.1:8787`, so start the Rust server first. The strict
Content-Security-Policy is set by the Rust server, so check the built site
through it before shipping a change.

## Keyboard shortcuts

| Keys              | Action                               |
|-------------------|--------------------------------------|
| `/`               | Search the current section           |
| `N`               | New vault item                       |
| `E`               | Edit the open vault item             |
| `Ctrl K` / `⌘K`   | Search everything, or run a command  |
| `Ctrl Enter` / `⌘ Enter` | Save the item being edited    |
| `↑` `↓`           | Move through the vault list          |
| `Enter`           | Send a message (`Shift Enter` for a new line) |

## Layout

```
server/src/
  main.rs       routes, static files, security headers, dev bootstrap
  config.rs     environment variables
  state.rs      application state and Tx, the only way handlers touch storage
  physical.rs   SQLite storage; knows nothing about encryption
  barrier.rs    encrypts everything written to storage; keyring, seal, rotation
  shamir.rs     Shamir's secret sharing for the unseal key
  sys.rs        operator endpoints: health, initialise, unseal, seal, rotate
  auth.rs       tokens, sign-in challenges, rate limits
  identity.rs   accounts, devices, prekeys
  vault.rs      versioned key/value store of client-encrypted items
  files.rs      encrypted file storage, share links, expiry
  messaging.rs  message relay, per-device queues, WebSocket
  audit.rs      append-only, hash-chained audit log
  error.rs      one error type, always JSON
  util.rs       time, randomness, encoding, hashing
  tests.rs      API tests

web/src/
  lib/          client library, no UI
    crypto/     primitives, key hierarchy, Double Ratchet, file encryption, KDF worker
    store/      IndexedDB storage and the sealed (encrypted) local store
    session.ts  sign-up, sign-in, recovery, lock, unlock cache
    vault.ts    vault items, sync, history, password generator
    files.ts    upload and download pipeline, worker pool, share links
    messaging.ts  contacts, sessions, fan-out, receipts, live connection
    compress.ts, filepipe.ts, files.worker.ts, api.ts, bytes.ts
  app/          the interface
    main.ts     entry point: session, services, page mounting
    shell.ts    status bar, theme, lock, search palette, idle lock
    gate.ts     server setup, unseal, sign-in, sign-up, recovery
    services.ts vault, files and messaging for the unlocked account
    rux.ts      Astro UXDS components in use
    ui.ts       toasts, dialogs, clipboard, formatting
    pages/      vault, files, messages, settings, shared-link download
  layouts/      the one page layout
  pages/        Astro pages: /, /files/, /messages/, /settings/, /get/, 404
  styles/       app.css, built on Astro UXDS tokens
web/tests/      crypto, ratchet and end-to-end tests
deploy/         Dockerfile and compose file
scripts/dev.sh  build everything and run in development mode
```
