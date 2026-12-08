# Tauri / `matrix-rust-sdk` spike — design + VERIFIED result

**Status:** Spike **compiled + ran** (2026-07-04). Answers "does our `MatrixDataLayer`
contract map cleanly onto `matrix-rust-sdk`, and what's the bridge shape?" — the real
de-risking question for the mobile/native milestone. **Answer: yes, verified.**

> **Verified (headless).** The risky part — the native `matrix-sdk` data-layer slice —
> was **actually built and run against a live Synapse**, not just designed (see §0).
> Rust 1.96 installed cleanly (brew); `matrix-sdk` 0.17 (incl. `matrix-sdk-crypto`)
> compiled in **1m15s** on Apple silicon; a program driving **login → create_room →
> sync → list rooms** ran end-to-end. What remains _unverified_ is only the
> lower-risk / hardware-gated layers: the Tauri **GUI window** (proven tech, but needs
> a display) and **mobile packaging/signing** (needs devices + certs). The full-port
> execution steps are §7.

## 0. What was actually run (the verification)

The throwaway probe crate that produced this output has since been **removed** — it had
served its de-risking purpose (the verified result is recorded here). It was a standalone
`cargo` crate, run against the local Synapse (not
the full Tauri wrapper — the SDK slice is the risk; the webview shell is not) with
`matrix-sdk = { version = "0.17", features = ["e2e-encryption"] }`:

```
[spike] connecting to http://localhost:8008 as spike
[spike] logged in: user_id=Some("@spike:localhost") device_id=Some("FCTCWQCJYI")
[spike] created room !lMgledySoJExrWdDnx:localhost
[spike] syncing once…
[spike] joined_rooms = 1
        !lMgledySoJExrWdDnx:localhost  name="Empty Room"
[spike] OK — matrix-sdk login + create + sync + list ran natively.
```

**Findings:**

- **Contract shape maps 1:1.** The code mirrors `loginPassword` / `createRoom` /
  `listRooms` and worked with **one** manifest fix — the only friction the compile
  surfaced (below). No API-shape surprises.
- **Native crypto compiles** — `matrix-sdk-crypto v0.17.0` built (the §4 payoff is now
  verified, not asserted).
- **The "long compile" concern was overstated** on Apple silicon: full cold build 1m15s.
- **Only real gotcha:** `matrix-sdk` 0.17 exposes **no `rustls-tls`/`native-tls`
  feature** (TLS is internal via its `reqwest`); the manifest just needs
  `features = ["e2e-encryption"]` over defaults. Exactly the kind of thing a design-only
  spike would have gotten wrong.

## 1. Why Tauri is the shape

The `MatrixDataLayer` contract exists precisely so a second implementation can sit
behind it. On web that's `WebDataLayer` (matrix-js-sdk, rust-crypto via WASM). On
native it's a **`TauriDataLayer`** that calls a **Rust backend hosting
`matrix-rust-sdk`** — the same rust core Element ships, but native instead of WASM.
Tauri v2 is stable (2.9.x) and builds **iOS + Android from the same Rust core**, with
biometric/notifications as first-class plugins.

The existing frontend (our React app) is unchanged — Tauri uses it as the webview UI.
`selectDataLayer` picks `TauriDataLayer` when it detects the Tauri runtime, exactly
like it picks the seeded in-memory layer under `VITE_E2E`.

```
┌─────────────────────────────────────────┐
│  React UI (unchanged)                    │
│  selectDataLayer → TauriDataLayer        │  ← TS
│        │  invoke()          event listen │
├────────┼───────────────────────┼─────────┤
│        ▼                       ▲          │
│  #[tauri::command] handlers    │ emit     │  ← Rust (Tauri core, tokio)
│        │                  sync task       │
│        ▼                       │          │
│  matrix-rust-sdk (Client, crypto, store) │
└──────────────────┬───────────────────────┘
                   ▼  HTTPS
             your homeserver
```

## 2. The bridge (the one genuinely new piece)

Two directions:

- **Request/response** (most of the contract) → **Tauri `invoke` → `#[tauri::command]`**
  async handlers that call `matrix-sdk` and return a DTO. 1:1 with our methods.
- **Server-driven events** (our `EventEmitter`: `room.updated`, `timeline`, presence,
  `audit.emitted`, …) → the SDK's **sync stream**. `matrix-sdk` exposes sync as an
  async stream / `sync_with_callback` over a `tokio::mpsc` channel; a background task
  drains it and **`app_handle.emit(...)`s Tauri events**, which the `TauriDataLayer`
  subscribes to (`@tauri-apps/api/event`) and re-emits on our existing bus. So the
  router/hooks upstream don't change — only the _source_ of the emit does.

**DTO sharing.** Our `shared-types/` DTOs become the IPC wire format. Keep the Rust
`serde` structs in sync with **`typeshare`** or **`ts-rs`** (codegen one side from the
other) rather than hand-mirroring — a hand-mirror of ~60 DTOs will drift exactly like
`implementation-inventory.md` did. This is the same "one source of truth for the
contract" discipline we already enforce for `MatrixDataLayer`.

## 3. Contract → `matrix-rust-sdk` mapping (the de-risking analysis)

| Contract group                                                         | `matrix-rust-sdk` surface                                                                        | Friction                                                |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Auth (`loginPassword`/`discover`/`session`/`logout`)                   | `Client::builder().server_name/homeserver`, `matrix_auth().login_username`, well-known discovery | Low — direct                                            |
| Rooms (`listRooms`/`getRoom`/`create`/`update`/`enableRoomEncryption`) | `client.rooms()`, `Room` state, `create_room`, `send_state_event`                                | Low                                                     |
| Timeline (`getTimeline` + pagination)                                  | **`matrix-sdk-ui` `Timeline`** (paginates, dedupes, local echo)                                  | Low–med — adopt `matrix-sdk-ui`, don't hand-roll        |
| Send/edit/redact/react                                                 | `Room::send`, `Room::redact`, relations                                                          | Low                                                     |
| Spaces (`getSpaceRooms`/`tree`/child add/remove)                       | room-hierarchy API + `m.space.child` state                                                       | Low                                                     |
| Search (`search`, public dirs)                                         | `/search` via `client.send`; **local/E2EE index → Tantivy (native)**                             | Med — but native _unblocks_ a persistent index (see §4) |
| Admin (Synapse `/_synapse/admin/...`)                                  | raw request with the user's token (`client.send` custom)                                         | Low — same as web (model A)                             |
| **Crypto / E2EE**                                                      | **built into `matrix-sdk`** (same rust-crypto), native crypto store                              | **This is the payoff — see §4**                         |
| Media/blobs                                                            | `client.media()` fetch → bytes; native file handling                                             | Low                                                     |
| Push (`enablePush`)                                                    | native APNS/FCM via Tauri notification plugin + Sygnal                                           | Med — infra (Sygnal), but native makes it real          |
| Event emitter                                                          | sync stream → Tauri events → our bus (§2)                                                        | Med — the one new architectural piece                   |

**Verdict:** no red flags. The contract was shaped by the same Matrix concepts the
rust SDK exposes, so most methods are near-1:1. The only genuinely new work is the
sync-stream→event bridge (§2), and adopting `matrix-sdk-ui`'s `Timeline` instead of
re-deriving pagination.

## 4. What native unblocks — several deferred decisions land here

This is _why_ the milestone matters, not just "mobile":

- **Crypto store at rest** → native **OS-keychain `storageKey`**. `docs/crypto-store-at-rest-decision.md`
  explicitly deferred app-layer encryption of the crypto store **to the native build** —
  this is that build. Resolves the audit #2 Medium residual.
- **Persistent search index** → **Tantivy** on device (the E2EE/offline index the
  ROADMAP kept memory-only under IL-4).
- **Outbound queue persistence** → now has an OS-protected at-rest home (still needs the
  data-at-rest sign-off, but the blocker was "browser has no safe at-rest" — native does).
- **Push** → real APNS/FCM (the currently-stubbed `enablePush`).
- **Biometric quick-unlock** → Tauri's built-in biometric plugin (the variant deferred
  from the WebAuthn/SSO biometric decision as needing native + an at-rest sign-off).
- **True iOS/Android.**

So a chunk of the "deferred to native / IL-4-blocked" backlog is really "blocked on
_this_ milestone existing."

## 5. Illustrative bridge code (NOT compiled — shape only)

```rust
// src-tauri/src/matrix.rs  — one representative command
#[tauri::command]
async fn login(state: State<'_, App>, hs: String, user: String, pw: String)
    -> Result<SessionDto, DataLayerError> {
    let client = Client::builder().homeserver_url(&hs).build().await?;
    client.matrix_auth().login_username(&user, &pw).send().await?;
    *state.client.lock().await = Some(client.clone());
    spawn_sync_forwarder(client, state.app.clone());   // sync stream → tauri events
    Ok(session_dto(&client))
}
```

```ts
// src/data/tauri/TauriDataLayer.ts — the TS side (spike slice)
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
class TauriDataLayer implements MatrixDataLayer {
  async loginPassword(hs: string, user: string, pw: string): Promise<SessionDTO> {
    return invoke("login", { hs, user, pw }); // DTO comes back over IPC
  }
  async listRooms(filter: RoomFilter): Promise<RoomDTO[]> {
    return invoke("list_rooms", { filter });
  }
  // sync forwarder → our bus
  #init() {
    void listen("mx://room.updated", (e) => this.emit(e.payload));
  }
  // …remaining methods throw Unsupported for the spike slice
}
```

`selectDataLayer` gains a `"__TAURI_INTERNALS__" in window` branch that dynamic-imports
this — mirroring the existing `VITE_E2E` seam, and equally dead-code-eliminated from the
plain web build.

## 6. Mobile / packaging / signing (honest gaps)

- Tauri v2 targets iOS + Android from one core; frontend is our existing build.
- Needs **Apple developer cert + provisioning profile** (iOS) and an **Android keystore**;
  **DoD distribution is via MDM**, not the public App/Play stores.
- These need real devices + certs this environment doesn't have — the same class of
  gap as the SSO-path and real-Synapse verification.

### Required pre-package step: pin the webview CSP `connect-src`

**Unlike the web serving tier, the Tauri CSP is baked into the app binary at build
time** (`generate_context!` embeds `tauri.conf.json`), so it cannot be edited
per-deployment the way `nginx.conf` can. Until the native `TauriDataLayer` is the
active layer, a Tauri build falls back to `WebDataLayer`, which fetches the
**homeserver from the webview** — so the CSP must allow that origin.

`tauri.conf.json` ships `connect-src … http://localhost:8008
https://REPLACE-WITH-YOUR-HOMESERVER` (localhost for `cargo tauri dev`; the
placeholder for real builds). **Before `cargo tauri build`, replace the placeholder
with the deployment's homeserver origin** (and drop `http://localhost:8008` for a
production package) — the native equivalent of the nginx `connect-src` pin in
`deploy/README.md`. As shipped, a native package reaches **only** `localhost:8008`,
not a real homeserver, until this step is done.

> Once `TauriDataLayer` is wired and selected (`VITE_TAURI_DL=1`), the Rust process
> does all networking and this pin is no longer needed — `connect-src` can drop back
> to IPC-only (`'self' ipc: http://ipc.localhost`).

## 7. Run the compiling spike (for a toolchain-equipped machine)

Thin slice = prove the bridge end-to-end with `loginPassword` + `listRooms`:

```sh
# 1. Toolchain
curl https://sh.rustup.rs -sSf | sh
cargo install tauri-cli --version '^2'

# 2. Wrap the existing frontend (adds src-tauri/, keeps our Vite app as the UI)
cargo tauri init            # devUrl → the Vite dev server; frontendDist → dist/

# 3. Rust deps in src-tauri/Cargo.toml
#    matrix-sdk = { version = "0.17", features = ["e2e-encryption", "sqlite"] }
#    matrix-sdk-ui, tokio, serde, ts-rs/typeshare

# 4. Implement two commands (login, list_rooms) + the sync forwarder (§5),
#    add src/data/tauri/TauriDataLayer.ts + the selectDataLayer branch.

# 5. Run
cargo tauri dev
```

**Success criteria:** against a live Synapse, `login` returns a real `SessionDTO` and
`list_rooms` returns the joined rooms — proving contract-shape + bridge + crypto-store
init end-to-end on native. Optionally point the existing auth/listRooms **contract
cases** at the `TauriDataLayer` (Node can't host the native runtime, so this is a
`cargo tauri dev` smoke or a WebDriver e2e, not `vitest`).

## 8. Effort + sequencing

The **full** port is the single largest remaining milestone — a second data layer
(all ~60 methods in Rust) + the native shell + per-platform packaging/signing. Recommend
sequencing it **after the web handoff** (or letting the receiving team own it), with
**this spike run first** to lock the bridge + DTO-codegen approach. The spike itself is
~1–2 days on a toolchain-equipped machine; the full port is weeks.

## Sources

- Tauri — [2.0 stable](https://v2.tauri.app/blog/tauri-20/); [mobile develop](https://v2.tauri.app/develop/plugins/develop-mobile/)
- `matrix-rust-sdk` — [crate](https://crates.io/crates/matrix-sdk); [docs](https://docs.rs/matrix-sdk/latest/matrix_sdk/); [repo](https://github.com/matrix-org/matrix-rust-sdk)
