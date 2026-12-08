# E2E (Playwright)

Browser-level coverage of the **real built app** — the biggest test-pyramid gap
called out in the 2026-07-02 audit. Unit/contract tests mock the data layer and
render components in isolation; these drive the actual app (boot → data-layer
resolve → routing → interaction) in a real browser.

## Run

```
npm run e2e            # starts both dev servers automatically (webServer config)
npx playwright test --ui
```

First run needs the browser once: `npx playwright install chromium`.

## Three flavors (three Playwright projects)

- **`boot`** — real `WebDataLayer` (+ matrix-js-sdk) on `:5173`. Backend-free: the
  app contacts no homeserver until a login is submitted, so these cover boot, the
  sign-in surface, and its client-side guards, deterministically. Specs:
  `sign-in.spec.ts`.
- **`flows`** — seeded `InMemoryDataLayer` on `:5174` (`npm run dev:e2e`, which sets
  `VITE_E2E=1`). Boots signed-in as a **server admin**, so these cover **post-login
  flows** — room list, opening a room, sending a message (`flows.spec.ts`) — and
  the **manage console** — open from the account menu, list server users, and the
  server-admin **mutations** (create account / deactivate / reset password / destroy
  room) (`admin.spec.ts`). No homeserver. Seed: `src/data/e2e/e2e-data-layer.ts`.
- **`synapse`** — real `WebDataLayer` on `:5173` against a **LIVE local Synapse**
  (`verification/`'s compose, default `http://127.0.0.1:8008`, override via
  `E2E_SYNAPSE_URL`). The **browser-crypto regression net** (`e2ee.spec.ts`):
  registers a fresh account over open registration, signs in through the real UI,
  and asserts the invisible E2EE bootstrap completed — the one-time "Save your
  recovery code" surface only appears when the crypto WASM initialized in a real
  browser AND the bootstrap ran against the server (the failure mode Node tests
  can't see; a Vite pre-bundling change once killed browser crypto for a whole
  milestone). **Self-skips** when no Synapse is reachable, so CI and plain
  `npm run e2e` stay green without one.

The in-memory seam is guarded by **`import.meta.env.DEV && VITE_E2E === "1"`**.
`DEV` is a compile-time `false` in ANY production build (`vite build`) — even if
`VITE_E2E=1` is set in the environment — so the branch, its dynamic import, and
`InMemoryDataLayer` are **dead-code eliminated** from prod. Verified: `VITE_E2E=1
npm run build` emits no e2e chunk and no seed/InMemory in any shipped `.js`. A
production build can never ship the seeded fake layer. (Guarding on `VITE_E2E`
alone was NOT enough — a `VITE_E2E=1` prod build would have shipped it.)

## Not covered yet (follow-ups)

- **Broader real-homeserver flows** — the `synapse` project now covers real login,
  the E2EE bootstrap, a create-room → send round-trip verified by polling Synapse
  itself (an independent session sees the event — the web `sendMessage` doesn't
  await `/send`, so only the server can confirm it), an **encrypted-room** send
  proving the server stores only `m.room.encrypted`, never the plaintext, and a
  **two-user encrypted round-trip** — Alice invites Bob to an encrypted room and
  Bob's separate browser context DECRYPTS her message (Megolm key sharing across
  devices, the full E2EE delivery path). The project runs serially and retries
  Synapse 429s, so the bursty fresh-account registrations don't flake. Extending to
  federation / cross-server would need a second homeserver.
- ~~**SSO popup flow**~~ — **COVERED** since 2026-08-31 by the `sso` project
  (`sso.spec.ts`), once the dev Keycloak landed. It drives the real popup, the
  real IdP form and a real token exchange, and self-skips when Synapse or Keycloak
  is missing. Covers sign-in, the E2EE bootstrap over SSO completing with no
  password challenge, and device reuse across two sign-ins.
  **Still not covered:** the Tauri loopback redirect — it swaps the popup for a
  system browser and an RFC 8252 listener in Rust, so it needs the desktop build
  and cannot be driven from a page context.
- ~~**Admin _mutations_**~~ ✅ **done** — `admin.spec.ts` now drives all four
  through the seeded in-memory layer: create account (appears in the list),
  deactivate (two-step confirm → badge), reset password (entry closes on success),
  destroy room (two-step confirm → leaves the list). The seed gained an `adminRooms`
  fixture (incl. rooms the admin isn't in) so destroy has org-wide targets.
