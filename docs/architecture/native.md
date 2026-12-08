# The native layer (Tauri + Rust)

The desktop app is the same React frontend running inside a [Tauri](https://tauri.app/)
v2 shell, with the Matrix backend implemented in **Rust** (`matrix-rust-sdk`
0.17 + `matrix-sdk-ui`) instead of `matrix-js-sdk`. It reaches functional parity
with the web layer behind the identical [data-layer contract](data-layer.md), so
nothing above the data layer changes between web and native.

## The bridge

The seam is `@tauri-apps/api`'s `invoke`:

- **TS side** ([`src/data/tauri/`](../../src/data/tauri/)): `TauriDataLayer`
  implements `MatrixDataLayer` by `invoke`-ing named Rust commands and returning
  the DTOs they produce. It also subscribes to the Rust event stream and re-emits
  onto the shared [data-layer event bus](data-layer.md#pushed-updates-the-event-bus),
  so query invalidation works exactly as on web.
- **Rust side** ([`src-tauri/src/`](../../src-tauri/src/)): ~59 `#[tauri::command]`
  functions grouped by area in [`commands/`](../../src-tauri/src/commands/) (auth,
  rooms, spaces, timeline, members, devices, encryption, media, search, admin,
  sso, directory, profile). Each takes the shared `AppState`, calls the SDK, and
  returns a **serde DTO** that serializes to the exact TS contract shape.

Commands are registered in [`lib.rs`](../../src-tauri/src/lib.rs). DTOs live in
[`dto.rs`](../../src-tauri/src/dto.rs) and serialize `camelCase`; they are kept in
lockstep with the TS DTOs by the [DTO-parity gate](data-layer.md#keeping-the-layers-honest).

## `AppState` and `require_client`

[`state.rs`](../../src-tauri/src/state.rs) holds the single source of session
truth: the live `matrix_sdk::Client`, the active account, the sync task handle,
and the machinery below. Commands obtain the client through `require_client()`,
which returns a typed `NotAuthenticated` error when signed out — so a command can
never operate on a half-installed session.

## The session lifecycle (the subtle part)

Login, stay-signed-in restore, and logout can race — a background restore, a
fresh login, and a logout may overlap. The native layer serializes them with an
explicit lifecycle rather than hoping the timing works out:

- A **generation counter** stamps each attempt; a `restore_lifecycle` mutex
  serializes invalidate / claim / commit / teardown.
- **`commit_restore(generation, …)`** installs a session **atomically and only if
  still current** — a superseded attempt is a no-op and its sync is aborted, so a
  slow restore can't clobber a newer login.
- **`invalidate_restore` / `teardown_session`** bump the generation, abort +
  await the restore/sync tasks, and return the exact account key the store was
  opened with (so logout can purge at-rest state even if a best-effort session
  persist failed).
- An **orphan-store** slot (`pending_store`) makes sure a store opened during a
  login's pre-install window is cleaned up on logout / SSO supersede / failed
  retry.

Two performance/UX notes baked into the flow:

- **Progressive login**: the login screen dismisses instantly; the wrong password
  fails in one round-trip via a **memory-probe** — authentication happens first on
  a throwaway storeless client (no ~8 s encrypted-store KDF), and the persistent
  store is only opened off the critical path once credentials are known good.
- **Encryption bootstrap runs _after_ install**, so SSO-UIA's minutes-long
  browser poll can't block the session install past `require_client`'s window.

Because this isn't visible from the type signatures, it's the part most worth
reading in [`state.rs`](../../src-tauri/src/state.rs) +
[`commands/auth.rs`](../../src-tauri/src/commands/auth.rs) before changing auth.

## Sync forwarding

[`bridge.rs`](../../src-tauri/src/bridge.rs) runs the sync loop (`spawn_sync`) and
forwards a single Tauri event (`MX_EVENT`) on each meaningful change. The TS shim
turns that into the same `room.updated` / `session.state` events the web layer
emits — one invalidation path for both runtimes.

## Crypto + persistence at rest

Native persistence is allowed (the desktop trust domain), and it's what makes
E2EE "invisible" across restarts:

- A **persistent sqlite crypto store** (`bundled-sqlite`) keeps device keys +
  Megolm sessions across logout/restart.
- [`crypto.rs`](../../src-tauri/src/crypto.rs) persists the **session** — the OS
  **keychain** in release builds; a `0600` temp file in debug (`tauri:dev`). It
  also remembers the (non-secret) **device_id** per (server, user) so a repeat
  login reuses the same device + store — invisible E2EE with no re-verification.
- `clear_session()` on logout removes the persisted session; the account's
  at-rest crypto state is purged with the exact key captured at login/restore.

Contrast the web layer, which is memory-only for sync + session by IL‑4 design.
See [e2ee-and-data-at-rest.md](e2ee-and-data-at-rest.md).

## SSO on native

SSO uses an **RFC 8252 loopback redirect** ([`commands/sso.rs`](../../src-tauri/src/commands/sso.rs)):
the system browser handles the IdP login (so hardware passkeys/WebAuthn work),
and the token transits `127.0.0.1` only. Destructive crypto/device operations
that need re-auth are satisfied via Synapse's SSO **UIA fallback** page + a
`FallbackAcknowledgement` poll.

## Error mapping

[`error.rs`](../../src-tauri/src/error.rs) maps SDK/HTTP errors to the same typed
`AppError` codes the web layer uses (`opaque(...)` logs the raw SDK detail to
stderr and returns a clean, code-based, user-safe message), so the UI sees
identical error semantics on both runtimes.

## Build & packaging

`cargo build --bin chat-tauri` compiles the desktop binary end-to-end (runtime +
embedded frontend + every command); `tauri:dev` / `tauri:build` are the dev/
release scripts. Remaining native work is **packaging/signing + bundle assets**
(cert/hardware-gated) — see [`docs/ROADMAP.md`](../ROADMAP.md). The Rust bridge's
own history/spike notes are in [tauri-spike.md](../tauri-spike.md).
