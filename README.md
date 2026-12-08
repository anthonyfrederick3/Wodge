# AstroNote

AstroNote is a web app for three things: an encrypted vault for passwords, notes
and keys; encrypted file storage and transfer with Zstandard compression; and
end-to-end encrypted messaging. The front end is Astro. Its
screens are moving from the Astro UXDS design system to React and shadcn/ui. The back end is one Rust binary. The storage side follows
OpenBao's design (an encrypting barrier, key shares, seal and unseal, a
versioned key/value store, an audit log). The messaging side follows Wire's
(per-device keys, prekeys, Double Ratchet, client-side fan-out to every
device). It is built from scratch; it does not wrap an existing product.

Everything is encrypted in the browser before it is sent. The server stores
ciphertext and encrypts that again at rest.

Requirements and architecture: https://claude.ai/artifact/92jWK4SF27KvqXTyLZteUc

## Quick start

You need Rust (1.85 or newer) and Node 22 or newer.

```bash
cd web && npm install && npm run build
```

```bash
cargo build --release
```

```bash
ASTRONOTE_DEV=1 ./target/release/astronote-server
```

Run the last two from the project root, then open http://localhost:8787 and
create an account. `scripts/dev.sh` does all three steps.

To try messaging with two accounts on one machine, open the second one at
http://127.0.0.1:8787. The browser treats it as a different site, so it gets
its own storage.

### Development mode and production

With `ASTRONOTE_DEV=1` the server creates its root key on first start, keeps a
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

## Use from another PC

By default the server only accepts connections from the machine it runs on.
To use AstroNote from another PC, leave the backend on the default loopback
address and expose HTTPS through Caddy on the same PC. Start AstroNote without
development mode. `ASTRONOTE_TLS_PROXY` is not needed here: it is only
required when the backend itself listens on a non-loopback address.

The commands are for a server PC running Windows. Run them in PowerShell from
the project folder. `192.168.1.50` stands for the server PC's real address.

[Caddy](https://caddyserver.com/docs/install) is a web server that issues its
own certificates. `deploy/Caddyfile` runs it on the server PC, in front of
AstroNote.

1. Install Caddy on the server PC: `scoop install caddy`,
   `choco install caddy`, or download `caddy.exe` and put it on the `PATH`.

2. Allow inbound TCP 443 from the local network (PowerShell as
   Administrator):

   ```powershell
   New-NetFirewallRule -DisplayName "AstroNote HTTPS" -Direction Inbound -Protocol TCP -LocalPort 443 -RemoteAddress LocalSubnet -Action Allow
   ```

3. Leave AstroNote running and open a second PowerShell window in the project
   folder. Give Caddy the server PC's address, check the configuration, then
   start it:

   ```powershell
   $env:ASTRONOTE_SITE = "192.168.1.50"
   ```

   ```powershell
   caddy validate --config deploy\Caddyfile
   ```

   ```powershell
   caddy run --config deploy\Caddyfile
   ```

   On its first run Caddy creates a certificate authority and may ask for
   permission to add it to the server PC's trusted certificates.

4. Copy the authority's root certificate, `root.crt`, to the other PC. This
   opens the folder it is in:

   ```powershell
   explorer "$env:APPDATA\Caddy\pki\authorities\local"
   ```

   Copy `root.crt` only. `root.key` in the same folder must never leave the
   server PC.

5. On the other PC, trust that certificate.

   Windows, in PowerShell opened as Administrator:

   ```powershell
   certutil -addstore -f Root root.crt
   ```

   macOS:

   ```bash
   sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain root.crt
   ```

   Firefox keeps its own list: Settings, Privacy & Security, Certificates,
   View Certificates, Authorities, Import.

   Trusting it lets the server PC vouch for any website to that PC's
   browsers, so only do this for a server PC you trust.

6. On the other PC, open `https://192.168.1.50` and sign in.

Things to know:

- The browser treats `https://192.168.1.50` and `http://localhost:8787` as
  different sites with separate storage, so an account that signs in at one
  is a new device at the other.
- If the server PC's address changes, set `ASTRONOTE_SITE` to the new one and
  restart Caddy. The other PCs keep trusting the same root certificate, but
  the new address is again a different site to their browsers. Reserving the
  address in the router avoids this.
- Behind Caddy the server sees every request as coming from `127.0.0.1`, so
  the per-address limits on sign-in and sign-up count all PCs together.

## Configuration

Set with environment variables.

| Variable                  | Default          | Meaning                                             |
|---------------------------|------------------|-----------------------------------------------------|
| `ASTRONOTE_ADDR`            | `127.0.0.1:8787` | Listen address                                      |
| `ASTRONOTE_DATA`            | `./data`         | Database and chunk directory                        |
| `ASTRONOTE_WEB`             | `./web/dist`     | Built front end to serve                            |
| `ASTRONOTE_DEV`             | off              | Initialise and unseal automatically (never in prod) |
| `ASTRONOTE_MAX_CHUNK_MB`    | `16`             | Largest accepted file chunk                         |
| `ASTRONOTE_TOKEN_TTL_HOURS` | `336`            | Lifetime of a sign-in token                         |
| `ASTRONOTE_FSYNC`           | on               | Flush each chunk to disk before acknowledging it    |
| `ASTRONOTE_TRANSFER_DAYS`   | `30`             | How long a sent file or share link stays available  |

Flags accept `1`, `true`, `yes` or `on` to enable and `0`, `false`,
`no` or `off` to disable. Invalid settings stop startup.

- `ASTRONOTE_TLS_PROXY=1` confirms that a TLS-terminating proxy is configured.
  This is required for a non-loopback bind. Restrict access to the HTTP
  backend to the proxy. Development mode requires a direct loopback listener.
- Set `ASTRONOTE_BOARDS_URL`, `ASTRONOTE_DESIGN_URL` or `ASTRONOTE_GIT_URL`
  to advertise an optional service to clients. Use browser-facing HTTPS URLs
  without credentials, query strings or fragments. Unset or empty values
  disable the corresponding service.

The server serves these public capabilities and its supported sign-in methods
from `/config.json`. Currently the supported method is passphrase sign-in.
The browser loads this file on startup without contacting optional services.

### Sign-in and account recovery

Passphrase sign-in is enabled by default. Set `ASTRONOTE_PASSPHRASE=0`
to disable it after existing accounts have linked their organization identity.
New passphrases must be at least 12 characters and reach the top strength score.

To enable OIDC, set `ASTRONOTE_OIDC=1` and provide
`ASTRONOTE_OIDC_ISSUER`, `ASTRONOTE_OIDC_CLIENT_ID`,
`ASTRONOTE_OIDC_CLIENT_SECRET`, and `ASTRONOTE_PUBLIC_ORIGIN`.
Register the exact HTTPS redirect URI
`<public origin>/v1/auth/oidc/callback` in the provider and allow the
authorization code flow with PKCE. The provider must publish OIDC discovery
and support a confidential client authenticated with its client secret.
Link an existing account from Settings before turning off passphrase sign-in.
After the provider verifies identity, the recovery key unlocks encryption
keys locally. Keep the recovery key somewhere safe outside the browser.

Browser reload requires a new sign-in. Upgrading invalidates existing user
sessions so a token from the old unlock cache cannot be reused. New
application data stays in browser
memory. Existing local-only conversations from older versions are retained
until explicitly removed from Settings. Vault and file listings are fetched
again after sign-in. Server-backed encrypted chat history is tracked in #56.

To give a named account permission to re-provision users, copy its public
identity from Settings and add it to the server's
`ASTRONOTE_ADMIN_ACCOUNT_KEYS` environment variable. This is a
space-separated list of `user-id:public-account-key` pairs. Restart the
server to apply changes. A freshly signed-in admin can revoke a user's
sessions and devices from Settings and obtain a single-use enrollment code
valid for 15 minutes. The user enters that code at sign-in to create a new
identity. Prior encrypted data remains encrypted to the old identity.

## Docker

```bash
ASTRONOTE_TLS_PROXY=1 docker compose -f deploy/docker-compose.yml up --build
```

Configure a TLS-terminating proxy before running Compose. Compose publishes
the HTTP backend on the host's loopback address so a host proxy such as
`deploy/Caddyfile` can reach it. The first visit shows the setup screen.
Data lives in the `astronote-data` volume.

The image listens on `0.0.0.0:8787` inside the container, so running it
without Compose also needs `ASTRONOTE_TLS_PROXY=1`, or it stops at startup:

```bash
docker run -e ASTRONOTE_TLS_PROXY=1 -p 127.0.0.1:8787:8787 -v astronote-data:/data astronote
```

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
`target/release/astronote-server` and fall back to the debug build.

## Working on the front end

```bash
cd web && npm run dev
```

The Astro dev server proxies `/v1` (including the WebSocket) to a server on
`127.0.0.1:8787`, so start the Rust server first. The strict
Content-Security-Policy is set by the Rust server, so check the built site
through it before shipping a change.

Messages is the first screen on React and shadcn/ui; the others still use
lit-html and Astro UXDS. A React screen exports the same `mount` function as
the others and calls `createRoot` itself. Do not use Astro's `client:*`
directives: they add inline scripts, which the Content-Security-Policy blocks.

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
    session.ts  sign-up, sign-in, recovery, lock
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
  components/ui/  shadcn/ui components, added with `npx shadcn add <name>`
  styles/       ui.css, the entry point with the shadcn/ui theme; app.css, for screens still on Astro UXDS
web/tests/      crypto, ratchet and end-to-end tests
deploy/         Dockerfile, compose file and a Caddyfile for HTTPS on a local network
scripts/dev.sh  build everything and run in development mode
```

### The client contract

The UI (`web/src/app/`) reaches the backend only through the interface and typed
events in `web/src/client/contract.ts`. `web.ts` implements it over the real
server and `memory.ts` implements it in memory for UI tests. To add a feature,
add it to the contract, implement it in both, and cover it in
`web/tests/contract.test.ts`, which runs against both.

Requests, responses and live events are listed in `web/src/client/wire.ts`.
After changing one, run `npm run wire` in `web/` to update `contract/wire.json`;
`cargo test` then fails until the Rust types match.

## Architecture decisions

- [Group encryption, browser storage, administration, and deployment isolation](docs/architecture/0001-chat-trust-and-storage.md)
