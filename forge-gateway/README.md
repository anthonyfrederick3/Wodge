# chat-forge-gateway

The authorising reverse proxy for the embedded **Forgejo** git forge — the same
shape as `design-gateway/`. The gateway serves the forge's OWN origin (isolated
from the app origin) and is the single place that holds a Forgejo credential; the
browser reaches it cross-origin (the session mint + the embedded iframe), never
Forgejo directly. Every PROXIED request is forwarded to a PRIVATE Forgejo only
after its short-lived, HMAC-signed ticket verifies, with a server-side identity
injected — so a client can never reach Forgejo unmediated. (A few gateway-owned
endpoints are public by design: `/health`, the origin-pinned bridge script, and
the unauthenticated CORS preflight on the session mint.)

## What it does

Requests arrive under `/forge` (Forgejo's `ROOT_URL` sub-path) and fall into four
kinds:

- **Session mint — `POST /forge/_gateway/session`** (`handler.ts` → `handleSession`).
  The browser presents its Matrix bearer; the gateway verifies it via
  `chat-acl-bridge`, provisions/looks up this user's Forgejo identity, and issues a
  short-lived ticket in an `HttpOnly; SameSite=Lax; Path=/forge` cookie (returning
  the expiry so the client re-mints before it lapses). This is a cross-origin,
  credentialed request, so every response carries the pinned-app-origin CORS
  headers — the EXACT app origin, never `*` or a reflected value — so no other
  origin can read the response and obtain a ticket.
- **Bridge child script — `GET /forge/_gateway/bridge.js`** (`server.ts`,
  `bridge.ts`). Served (never proxied) with the pinned app origin baked in;
  referenced from Forgejo's `<head>` so the framed forge can `postMessage` the app.
- **Proxy — everything else under `/forge/*`** (`handler.ts` → `handleForge`). The
  ticket is verified and the Forgejo identity resolved, then the request is
  forwarded to the private upstream. `headers.ts` strips the client's own
  `Authorization` / `x-webauth-*` and the hop-by-hop headers, and the gateway
  injects the trusted `x-webauth-user` + `x-webauth-fullname` and a server-side
  token — so the asserted identity cannot be spoofed. Only the two pinned origins
  (app, forge) may drive the proxy; a request carrying any other `Origin` is
  `403`'d. EVERY response — proxied, redirect or gateway error — is re-framed so
  ONLY the pinned app origin may embed the forge (`enforceFrameAncestors`: drop the
  upstream `X-Frame-Options`, strip any upstream `frame-ancestors`, append our own).
- **`GET /health`** answers `200`.

## Access model — A1b (global "all git")

Today ANY authenticated Matrix user who mints a ticket reaches the forge: the
ticket is verified, but claims are not yet re-graded per repo. The per-room ACL
track (the next slice) re-grades `claims.userId` against room membership via
`bridge.canAccessAsUser`, and — once repos are ACL-scoped — must also stop passing
Forgejo's session cookie straight back through (see `headers.filterResponseHeaders`).
Until then nothing is repo-scoped — but the gateway is never an open proxy: no
valid ticket, no upstream.

## Run (dev)

Bring up Forgejo (`docker compose up -d forgejo`), then:

```
cd forge-gateway && npm install && npm run dev
```

The gateway listens on `:8790` — the forge's dev origin (`forge.localtest.me:8790`,
a same-site sibling of the app). `main.ts` loads `.env.dev` into any UNSET variable
(dev only — gated on `NODE_ENV=development`, which `npm run dev` sets). Required
config (`config.ts`): `FORGE_UPSTREAM_ORIGIN`, `HOMESERVER_URL`, `FORGE_TICKET_KEY`
(base64, ≥32 bytes), and the pinned `FORGE_APP_ORIGIN` + `FORGE_ORIGIN` (which MUST
differ — origin isolation). `FORGE_ADMIN_TOKEN` (site-admin provisioning) and the
rest are optional; see `config.ts` for the full list and defaults.
