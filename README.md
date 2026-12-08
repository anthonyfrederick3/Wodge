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
Opening it up to other PCs on the same network takes two steps: check that the
other PC can reach the server at all, then put HTTPS in front of it. Over
plain `http://` from another PC the page loads, but sign-in and encryption do
not work, because browsers only allow the crypto the app uses on HTTPS or
localhost.

The commands are for a server PC running Windows. Run them in PowerShell from
the project folder. `192.168.1.50` stands for the server PC's real address.

### 1. Check that the other PC can reach the server

On the server PC, stop AstroNote if it is running, then start it listening on
every network interface:

```powershell
$env:ASTRONOTE_ADDR = "0.0.0.0:8787"
```

```powershell
.\target\release\astronote-server.exe
```

The variable lasts for that PowerShell window. If you run in development
mode, set `$env:ASTRONOTE_DEV = "1"` as well, and remember what that mode is:
anyone on the network who can reach the port can reach a server that unseals
itself.

Allow inbound TCP 8787 from the local network. This one needs PowerShell
opened as Administrator:

```powershell
New-NetFirewallRule -DisplayName "AstroNote 8787" -Direction Inbound -Protocol TCP -LocalPort 8787 -RemoteAddress LocalSubnet -Action Allow
```

Find the server PC's address. It is the "IPv4 Address" of the adapter that is
connected to the network:

```powershell
ipconfig
```

On the other PC, open `http://192.168.1.50:8787`. If the AstroNote page loads,
the network path works. Stop there: signing in needs the HTTPS address from
the next step.

### 2. Add HTTPS with Caddy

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

Once HTTPS works, close the plain port again. Caddy reaches AstroNote on
`127.0.0.1`, so restart AstroNote without `ASTRONOTE_ADDR` and remove the first
firewall rule:

```powershell
Remove-NetFirewallRule -DisplayName "AstroNote 8787"
```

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

Flags accept `1`, `true`, `yes` or `on`.

## Docker

```bash
docker compose -f deploy/docker-compose.yml up --build
```

The image runs without development mode, so the first visit shows the setup
screen. Data lives in the `astronote-data` volume. Put a TLS-terminating proxy
in front of port 8787; `deploy/Caddyfile` is one for a local network (see
[Use from another PC](#use-from-another-pc)).

### Forgejo

Use the Forgejo overlay to add a **Forge** tab with repositories, issues, and
pull requests. Forgejo runs behind Caddy and uses your existing AstroNote sign-in.

```bash
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.forge.yml up -d --build
```

Open `https://app.wodge.localhost`. Caddy serves Forgejo separately at
`https://forge.wodge.localhost` and stores its local CA in `caddy-data`.
For a local deployment, export and trust the CA's public certificate using
your OS's certificate store. Containers persist repositories and Forgejo's
SQLite database in `forgejo-data`. Forgejo creates its bridge account at
first start and shares its API credential with AstroNote through the
`forge-credential` volume.

```bash
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.forge.yml \
  cp caddy:/data/caddy/pki/authorities/local/root.crt ./wodge-root.crt
```

For a public deployment, set `ASTRONOTE_APP_HOST` and `ASTRONOTE_FORGE_HOST`
to two distinct DNS names on the same site, such as `app.example.com` and
`forge.example.com`. Point both at Caddy. Set `ASTRONOTE_TLS` to your ACME
contact email for publicly trusted certificates. The two hosts must share the
same site so the client can use the host-scoped forge cookie inside the tab.
Publish TCP 80 and 443. The overlay publishes only Caddy. Run AstroNote in
its normal sealed mode and use the app's operator setup before admitting users.

In **Forge**, create a room and name its private repository. The room owner can
add existing Wodge accounts by username or remove them. Members can leave a
room. Each room has one repository and its members can use Forgejo to work
on issues and pull requests. AstroNote creates the Forgejo accounts and
mirrors membership automatically. Affected users temporarily lose forge access
while permissions are being applied. Forge rooms have their own roster and
repository. Group chat and spaces are tracked separately.

Repositories from the earlier manual Forgejo setup stay in its original
accounts. Import their contents into the corresponding room repositories to
make them available through room membership. Back up `astronote-data`,
`forgejo-data`, and `forge-credential` together so the roster and its mirrored
permissions can be recovered from the same point in time.

#### Native desktop client

Build and launch the Tauri client from the repository root after trusting the
local Caddy CA. It opens the existing Wodge interface, including the Forge tab,
in a native window. The window uses a private WebView and gives hosted
pages no Tauri IPC permissions.

```bash
cargo run --locked --manifest-path desktop/Cargo.toml
```

The desktop client defaults to the two local Compose origins. Set
`WODGE_APP_URL` and `WODGE_FORGE_URL` to the deployment's HTTPS origins to
connect elsewhere. The app uses the web sign-in for each desktop launch.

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
  components/ui/  shadcn/ui components, added with `npx shadcn add <name>`
  styles/       ui.css, the entry point with the shadcn/ui theme; app.css, for screens still on Astro UXDS
web/tests/      crypto, ratchet and end-to-end tests
deploy/         Dockerfile, compose file and a Caddyfile for HTTPS on a local network
scripts/dev.sh  build everything and run in development mode
```

## Architecture decisions

- [Group encryption, browser storage, administration, and deployment isolation](docs/architecture/0001-chat-trust-and-storage.md)
