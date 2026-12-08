# Deploying the AstroNote web client (serving-tier hardening)

The app is a static SPA. This directory is the production delivery path: a
multi-stage `Dockerfile` that builds the bundle and serves it from an
unprivileged nginx carrying the security headers an IL-4 / CUI deployment
expects. (Audit follow-up — the `2026-07-02` audit flagged the absence of a
client Dockerfile / serving config / CSP.)

> **Standing up a live deployment (homeserver + client)?** Start with the
> [go-live handoff guide](../docs/go-live.md) — it sequences this serving tier with
> the homeserver setup, SSO, audit→SIEM, and the decisions to make. This file is
> the client-tier detail it points into.

## Build & run

```sh
# From the AstroNote repo root, board-kit checked out beside it — the board
# surfaces are file:../board-kit dependencies, so they arrive through a
# BuildKit named context rather than this repo's own:
scripts/check-board-kit-pin.sh   # fails loudly if board-kit has drifted from board-kit.pin
docker build --build-context board-kit=../board-kit -f deploy/Dockerfile -t chat-web .
docker run --rm -p 8080:8080 chat-web
```

`board-kit.pin` records the board-kit commit this image must be built against, and
`scripts/check-board-kit-pin.sh` enforces it (run it before the build; dev-up warns
on drift). Publishing board-kit to a registry is the heavier durable fix, parked
with the registry-destination decision under "Releases" below.

Serves on `:8080` as a non-root user. Put it behind your TLS-terminating
ingress; `Strict-Transport-Security` assumes HTTPS.

## Point the client at your homeserver: `/config.json`

The bundle is **build-once, deploy-anywhere** — it carries no homeserver URL.
At boot it fetches `/config.json` (served next to the app) for the per-deployment
values, so you point the client at your homeserver by dropping **one file** — no
source edit, no rebuild. Start from [`config.example.json`](./config.example.json):

```json
{
  "homeserver": { "pinned": true, "defaultUrl": "https://chat.agency.gov" },
  "branding": { "appName": "Agency Chat" },
  "features": { "allowPasswordLogin": true, "allowSso": false, "allowSignUp": false },
  "addons": {
    "boards": {
      "serviceUserId": "@jam-sync:agency.gov",
      "editPowerLevel": 0,
      "managerPowerLevel": 50
    },
    "design": { "serviceUserId": "@design-sync:agency.gov" },
    "forge": { "origin": "https://forge.agency.gov" },
    "workspace": {
      "origin": "https://workspace.agency.gov",
      "serviceUserId": "@workspace-sync:agency.gov"
    }
  }
}
```

- **`homeserver.pinned`** — `true` locks the server picker to `defaultUrl` (single
  homeserver, the usual DoD case); `false` pre-fills it but lets users edit.
- **`features.allowSso` / `allowPasswordLogin`** — show/hide each sign-in method.
  Set `allowSso: true` only once your homeserver's OIDC/SSO is wired (see the
  go-live guide).
- **`features.allowSignUp`** — `true` adds "Create an account" to the sign-in page.
  Off unless set. It needs password sign-in and a homeserver with open
  registration (`enable_registration: true`), so leave it `false` in production.
- **`addons`** — the optional add-on tiers. Each is turned **on** by wiring it and
  **off** by omitting it; when a tier is off its whole surface disappears. Every tier
  is named the same way:

  | Tier                          | `addons` key           | Wire it with                                                       | Effect set / unset                                                             |
  | ----------------------------- | ---------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
  | **Boards** (jam / Excalidraw) | `boards.serviceUserId` | the jam-sync relay MXID (`@jam-sync:your.server`)                  | boards + "New jam board" appear and the relay is invited / no board UI         |
  | **Design** (Penpot)           | `design.serviceUserId` | the design-gateway MXID (`@design-sync:your.server`)               | design boards + "New design board" appear / no design UI                       |
  | **Forge** (Forgejo)           | `forge.origin`         | the forge's own **cross-origin** URL (`https://forge.your.server`) | the Activity hub embeds the forge / a "not connected" tile                     |
  | **Workspace** (CryptPad)      | `workspace.origin`     | the workspace's own **cross-origin** URL                           | reserved — parsed + isolation-checked; its hub surface ships in a later update |

  `workspace` also takes **`serviceUserId`** — the MXID workspace-gateway signs in as.
  It is invited to a room when a document is first created in or shared with that
  room; without it, room documents don't work.

  `boards` also takes **`editPowerLevel` / `managerPowerLevel`** — the power a member
  needs to edit a board's contents, and to rename or archive the board itself
  (default: edit from PL 0, manage from PL 50). Include them and you must set
  **both** — a half-written policy is fatal in production, because a mistyped key
  would silently leave editing open at PL 0. Enabling boards in a room writes these
  into `m.room.power_levels`, so they bind every Matrix client. **`chat-acl-bridge`
  is configured separately and must be given the same numbers** — see
  `acl-bridge/README.md`; if they disagree, this UI offers actions the bridge refuses.

  `forge.origin` / `workspace.origin` **must differ from the app's own origin** —
  isolation: an embedded-app XSS must not run where the E2EE keys and Matrix session
  live, so a same-origin value is treated as unconfigured.

  The legacy flat keys (`boardServiceUserId`, `designServiceUserId`, `forgeOrigin`,
  and a top-level `boards`) are still accepted for back-compat, but `addons` is
  canonical; when both appear, `addons` wins.

Place it in the served root (mount it into `/usr/share/nginx/html/config.json`, or
add it via your ingress) — **do not bake it into the image**, so the same image
ships to every environment. It's served with `no-store`, so an edit takes effect on
the next page load.

**In production `config.json` is REQUIRED and the client FAILS CLOSED.** A
missing, unreachable, hung (>5s), or non-JSON `config.json` shows a static "could
not load its configuration" message and does **not** boot — deliberately, so a
transient blip can't silently revert a pinned / SSO-only deployment to the
editable-`localhost`, password-on **dev** defaults (a client-side auth-policy
regression). The same applies field by field to anything security-significant: a
malformed `homeserver`, a non-boolean sign-in flag, or a partial `boards` block is
fatal in production rather than falling back. Non-security fields (`branding`) do
fall back, and an omitted `boards` block is a documented default rather than a
malformed one. (In dev there is no `config.json`
to serve, so a fetch failure falls back to defaults — dev-only.)

> The CSP `connect-src` below is separate and **must** still be pinned at the
> serving tier — `config.json` tells the app where to connect; the CSP tells the
> browser what to _allow_. Both must name your homeserver origin.

## Before production: pin the CSP `connect-src`

`deploy/nginx.conf` ships with a **placeholder** homeserver origin:

```
connect-src 'self' https://REPLACE-WITH-YOUR-HOMESERVER
```

Replace it with this deployment's homeserver origin(s) — and the identity/media
origins if they're separate hosts. The client talks to the homeserver at a
**runtime-configured** URL, so this can't be baked in at build time; it is a
per-deployment value. **Smoke-test in a browser after any CSP change** — a CSP
that's too strict fails closed (blank app), and only a real browser exercises
the app's runtime resource loads.

## Local network (LAN) deployment

Serves the production bundle from this Mac to other machines on the same network,
next to the normal dev stack. Needs `scripts/dev-up.sh` running (plus the design
tier for design boards), and `caddy` and `mkcert` from Homebrew.

```sh
scripts/lan-up.sh           # start, or restart after the LAN address changes
scripts/lan-up.sh --build   # rebuild from the current checkout, then restart
scripts/lan-down.sh         # stop
```

The app is at `https://<lan-ip>:8443` and the git forge at `https://<lan-ip>:8444`.
The bundle is served from `build/lan`, so other builds do not change the live site.
`/lan-rootCA.pem` is the certificate other machines can trust to avoid a browser
warning. Settings are in [`lan/config.json`](./lan/config.json).

Documents (CryptPad) are off here because CryptPad is pinned to its `localtest.me`
origins. The front does not proxy Synapse's admin API, so the server-admin console
works only through the dev app.

## Jam boards: the sync relay tier

Boards need one more service: the sync relay (`jam-sync/`) and its Postgres,
composed by [`docker-compose.jam.yml`](./docker-compose.jam.yml). The web
tier's nginx already routes `/jam-sync` to it by service name on a shared
network — same-origin, so the CSP needs **no** change for boards: `'self'`
covers both the WebSocket and the ticket mint.

Deployment order matters and is short:

1. **Create the service account** on the homeserver — a plain account, no
   appservice registration (that would be homeserver change control). One
   account, two configs: its access token becomes `JAM_SYNC_SERVICE_TOKEN` on
   the relay, its user id becomes `boardServiceUserId` in the client's
   `/config.json`. Enabling boards in a room invites that account; the relay
   accepts the invite itself the first time it needs the room.
2. **Bring up the jam tier** (`docker compose -f deploy/docker-compose.jam.yml
up -d`) with `JAM_POSTGRES_PASSWORD`, `JAM_SYNC_HOMESERVER_URL` and
   `JAM_SYNC_SERVICE_TOKEN` provided from your secret store. The relay applies
   its migrations before it listens and refuses to start if one fails.
   If `config.json` has a `boards` block, also set `JAM_SYNC_EDIT_POWER_LEVEL`
   and `JAM_SYNC_MANAGER_POWER_LEVEL` to the same numbers. Set both or neither:
   a half-written or non-integer pair refuses to start.
3. **Only then enable boards** in rooms / set `boardServiceUserId` in
   `config.json`. Enabling first merely queues invites the relay will accept
   later, but users opening boards in the gap see retryable 503s.

The relay runs **one replica with a recreate rollout** — never rolling. It
serializes each board's writes in one process; overlapping old and new
instances is a split-brain with both sides accepting writes. Clients ride out
the stop-start gap by reconnecting with fresh tickets and replaying. Its
`/jam-sync/health` answer names any room it cannot read
(`inaccessibleRooms`) — the fix is the "Re-invite board service" action in
AstroNote's board list.

## Design boards: the Penpot tier

Design boards embed Penpot as an **internal-only** component behind this same
nginx, composed by
[`docker-compose.design.yml`](./docker-compose.design.yml). Like the jam tier
it is same-origin, so the CSP needs **no** change — `'self'` covers the editor's
RPC, WebSocket, workers and assets. Unlike the jam tier it hardens isolation
with explicit network segmentation: Penpot's Postgres and redis sit on a network
marked `internal: true`, unreachable from anywhere but the backend, and only the
web tier publishes a port.

**The ingress contract** (this is the portable part — an ATO gateway can
reproduce the routing and denial rules without these exact containers). Under a
single AstroNote-owned prefix `/design-assets/`, from which the editor derives every
URL:

- `…/js`, `…/css`, `…/fonts`, `…/translation.*.js`, the embed bundle → the
  internal **assets** container (static; never Penpot's app shell);
- `…/api/main/methods/*`, `…/api/rpc/command/*` → the internal **backend** (RPC);
- `…/assets/*` → the backend (media); `…/ws/notifications` → the backend (WS);
- **everything else Penpot exposes** — dashboard, login, `…/api/management/*`,
  `…/dbg`, API docs, `…/metrics` — has **no route** and is denied.

Three layers keep identity honest, not one: (1) the ingress allowlist above;
(2) the backend runs the dangerous RPC methods **hard-disabled by flag**
(`disable-registration`, `disable-login-with-password`, `disable-prepl-server`,
`disable-backend-api-doc`, …) so even the shared `/api/main/methods` path can't
reach them; (3) the backend image carries the **middleware auth patch** (fork
`688bc0a`) that blocks identity forgery in the request parser. Method-LEVEL
allowlisting (restricting which of Penpot's ~154 methods the editor may call)
is deferred to the **design service**, which will mediate every call with a
scoped session — until then the path allowlist + flags + patch are the guarantee.

**Build the backend from the fork — never the prebuilt image.** `penpotapp/backend:<tag>`
on Docker Hub does **not** contain the auth patch. Build from the fork's
`feat/embed` (`./manage.sh build-backend-bundle && ./manage.sh
build-backend-docker-image --tag …`), collect the embed assets
(`frontend/scripts/collect-embed-dist.js` → `Dockerfile.design-assets`), push
both to your registry, and set the **digest-pinned** refs in `design.env` (see
[`design.env.example`](./design.env.example)). The compose's image vars have no
defaults, so a missing pin fails the deploy instead of silently pulling the
vulnerable image.

**Publish once, then run without the fork (clone only AstroNote + board-kit).** The
two fork-built images — `penpot-backend` (patched) and `penpot-design-assets`
(the embed bundle) — are the _only_ reason to have the Penpot fork checked out.
A maintainer builds and pushes them to a **private** registry with
[`design-publish.sh`](./design-publish.sh):

    docker login ghcr.io          # PAT with write:packages, as yourself
    deploy/design-publish.sh --namespace <org-or-user> --build

It prints digest-pinned `DESIGN_BACKEND_IMAGE` / `DESIGN_ASSETS_IMAGE` refs. Keep
the packages **private** while the upstream advisories are pre-disclosure — the
patched image discloses the fix. After that, anyone with an AstroNote + board-kit
checkout (no fork) runs the tier: set those two refs in `design.env`, and let the
two repo-built images (`web`, `design-gateway`) build from the checkout via the
overlay [`docker-compose.design.build.yml`](./docker-compose.design.build.yml):

    docker login ghcr.io          # to pull the private images
    docker compose \
      -f deploy/docker-compose.design.yml \
      -f deploy/docker-compose.design.build.yml \
      --env-file deploy/design.env up -d --build

The overlay adds `build:` for web + gateway (context: this repo, with `../board-kit`
as a named build context); backend + assets pull from your registry. `design-gate.sh`
stays the from-fork build + release proof, for maintainers.

**The deployment gate** ([`design-gate.sh`](./design-gate.sh)) is the reference
deployment _and_ the proof. It builds from the fork, pins every image by digest
via a throwaway local registry, stands the tier up, and asserts both properties
**live**: a forged-identity request through the public origin is rejected as
authentication-required (verified by mutation — the prebuilt vulnerable image
fails this exact check), and Penpot is unreachable directly (no published ports,
`internal: true` datastore network, dashboard/login/management/debug denied at
nginx). Run it: `deploy/design-gate.sh`.

**Not yet wired here:** the design service (identity provisioning + scoped
sessions), and the client's same-origin default pointing the editor at
`/design-assets/`. Those are the next steps; this tier stands up and proves its
isolation without them.

## Why the CSP looks the way it does

| Directive                                 | Value                          | Reason                                                                                                                                                         |
| ----------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `script-src`                              | `'self' 'wasm-unsafe-eval'`    | The Matrix **Rust crypto WASM** needs `wasm-unsafe-eval` to compile. No inline `<script>` is emitted (Vite bundles externally), so no `'unsafe-inline'`/nonce. |
| `style-src`                               | `'self' 'unsafe-inline'`       | The Radix UI primitives (dropdown/popover) set **inline `style` attributes** for positioning. No inline `<style>` blocks otherwise.                            |
| `img-src` / `media-src`                   | `'self' data: blob:`           | Authenticated media renders via `blob:` object URLs; some icons are `data:`.                                                                                   |
| `connect-src`                             | `'self' https://<homeserver>`  | Sync / API / authenticated-media fetches go to the homeserver. Pin per deployment.                                                                             |
| `frame-ancestors`                         | `'none'`                       | Not embeddable (clickjacking). Header-only — the reason CSP lives here, not in a `<meta>`.                                                                     |
| `object-src` / `base-uri` / `form-action` | `'none'` / `'self'` / `'self'` | Standard lockdowns.                                                                                                                                            |
| `worker-src`                              | `'self' blob:`                 | Defensive headroom for any worker the SDK spins up.                                                                                                            |

## Header set

`X-Content-Type-Options: nosniff` · `X-Frame-Options: DENY` ·
`Referrer-Policy: no-referrer` · `Permissions-Policy` (geolocation / mic / camera
/ … denied) · `Strict-Transport-Security` (2y, preload) ·
`Cross-Origin-Opener-Policy` + `Cross-Origin-Resource-Policy: same-origin` ·
per-path `Cache-Control` (immutable hashed assets, `no-store` shell).

## Not here (by design / scope)

- **TLS** terminates at your ingress, not in this image.
- A **`<meta>` CSP baseline** in `index.html` is intentionally NOT added: it
  can't set `frame-ancestors`/`form-action`, can't pin the per-deployment
  `connect-src`, and would risk breaking the running dev app without a browser
  test. The header set above is the enforced policy.
- An **SBOM** (CycloneDX) is generated in CI — see `npm run sbom` and the CI
  workflow.

## Releases

Pushing a **semver** tag (`vX.Y.Z` only — near-miss tags are rejected) runs
`.github/workflows/release.yml`. It first verifies the tagged commit is **on
`main`** and runs the **full quality gate** (audit + lint + typecheck + format +
coverage-gated tests + Playwright E2E smoke) — so a tag can't publish an artifact
that wouldn't pass CI or that points at an unreviewed commit. It then builds the app, generates the
CycloneDX SBOM, and publishes a **GitHub Release** with the build tarball + SBOM
attached (a SLSA build-provenance attestation is attempted, best-effort —
private-repo attestation needs GitHub Enterprise Cloud). **Publishing this container image to a registry is
deliberately not wired yet** — it needs a registry destination + auth decision.
When that's made: add a `docker/build-push-action` step (login → build from the
Dockerfile above → push by tag) with an SBOM/provenance attestation on the image.
