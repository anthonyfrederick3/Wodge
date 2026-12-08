# The data layer

The data layer is the spine of the whole system. Everything else — the React UI,
the hooks, the tests — is written against it, and the two runtimes (web, native)
are two implementations of it. If you understand this file you understand the
architecture.

## Why it exists

Three forces pushed toward "one interface, many implementations":

1. **Two runtimes, one UI.** The browser build talks Matrix via `matrix-js-sdk`
   (JS); the desktop build talks it via `matrix-rust-sdk` (Rust, over Tauri IPC).
   The React app must not care which — so it depends on an interface, and each
   runtime supplies a concrete backend.
2. **Testability.** Component and flow tests need a fast, deterministic backend
   with no homeserver. A third in-memory implementation provides that, and —
   crucially — it is the _same interface_, so tests exercise real UI wiring.
3. **IL‑4 containment.** Concentrating all backend I/O behind one seam makes the
   data-at-rest rules auditable in one place instead of smeared across the UI.

## The contract

The interface is [`packages/contracts/src/data-layer.ts`](../../packages/contracts/src/data-layer.ts)
— `MatrixDataLayer`, ~88 async methods spanning auth/session, encryption &
devices, spaces, rooms & DMs, timeline & messages, reactions & receipts, search,
members & moderation, server admin, audit, and push. Its inputs and outputs are
**DTOs** — plain serializable shapes in [`packages/contracts/src/dtos/`](../../packages/contracts/src/dtos/)
and [`packages/contracts/src/`](../../packages/contracts/src/) (`audit.ts`, `events.ts`). DTOs are the
wire format: they cross the Tauri IPC boundary as JSON and are what React
renders, so they are deliberately free of SDK types.

**The interface + DTOs are the source of truth.** This doc will not list the
methods; read the file. What matters architecturally is the _shape_: every
method is async, returns a DTO (or void), and throws a **typed error**
(`DataLayerError` / `AppError` with a stable `code` like `Forbidden`,
`NotFound`, `NetworkError`, `NotAuthenticated`) rather than a raw SDK error —
see [`src/data/errors.ts`](../../src/data/errors.ts) and
[`src-tauri/src/error.rs`](../../src-tauri/src/error.rs). The UI branches on
codes, never on SDK internals.

## Choosing an implementation: `selectDataLayer`

At boot, [`src/data/select-data-layer.ts`](../../src/data/select-data-layer.ts)
resolves exactly one implementation, in this order:

1. **`import.meta.env.DEV && VITE_E2E === "1"` → `InMemoryDataLayer`.** The
   seeded e2e layer. Guarded by **both** conditions because `DEV` is a
   compile-time `false` in any `vite build`: even a production build with
   `VITE_E2E=1` set will **dead-code-eliminate** this branch, its dynamic
   import, and the fake layer. A prod bundle can never ship the seeded backend.
2. **`isTauri() || VITE_TAURI_DL === "1"` → `TauriDataLayer`.** The native shell
   defaults here (the layer is at functional parity with web). `VITE_TAURI_DL=1`
   forces it in a plain browser to exercise the IPC bridge from dev tooling.
3. **otherwise → `WebDataLayer`.**

Every import is **dynamic** (`await import(...)`), so each backend lands in its
own lazy JS chunk: web users never download the Rust-bridge/`@tauri-apps` code,
native users never download `matrix-js-sdk`, and the ~1 MB SDK is off the
first-paint path. The same `vite build` output serves both the web deploy and
the embedded Tauri frontend (the branch is a runtime check).

`selectDataLayer` also wires the **event handlers** before returning, so the
caller can't forget to (see below).

## The three implementations

- **`WebDataLayer`** ([`src/data/web/`](../../src/data/web/)) — `matrix-js-sdk`.
  Uses a **`MemoryStore`** (sync state in the JS heap, never localStorage) and a
  **memory-only session** (the access token is not persisted): a browser reload
  re-authenticates, by IL‑4 design. The one at-rest exception is the **IndexedDB
  crypto store** (device/Megolm keys), a deliberate, documented carve-out —
  FDE-protected, not app-layer-encrypted (see
  [crypto-store-at-rest-decision](../crypto-store-at-rest-decision.md)). The
  god-object was decomposed into collaborators (search, shields, crypto engine,
  crypto-store locks, audit recorder).
- **`TauriDataLayer`** ([`src/data/tauri/`](../../src/data/tauri/)) — a thin TS
  shim that `invoke`s Rust commands and adapts the Tauri event stream to the
  data-layer event bus. All real work happens in [`src-tauri/`](../../src-tauri/)
  → [native.md](native.md). It **persists** (sqlite crypto store + OS-keychain
  session), which is allowed for the native trust domain.
- **`InMemoryDataLayer`** ([`src/data/in-memory-data-layer.ts`](../../src/data/in-memory-data-layer.ts))
  — a deterministic fake over plain `Map`s, seeded from a fixture
  ([`src/data/e2e/e2e-data-layer.ts`](../../src/data/e2e/)). No network. It
  implements the full contract (including admin mutations, spaces, invites) so
  UI flows are exercised end-to-end without a server.

## Pushed updates: the event bus

Matrix is push-driven (sync delivers new events, membership changes, etc.). Each
layer emits typed events (`room.updated`, `session.state`, …) through a small
[`DataLayerEmitter`](../../src/data/event-emitter.ts). `installDataLayerEventHandlers`
([`src/lib/query.ts`](../../src/lib/query.ts)) subscribes and translates them
into **TanStack Query invalidations**, so the UI refreshes reactively without
components knowing about sync. A mutation also emits immediately (optimistic
parity) rather than waiting for the server echo. On native, the Rust sync loop
forwards a single Tauri event that the shim re-emits onto this same bus — so web
and native drive the identical invalidation logic.

## Keeping the layers honest

Two gates stop the implementations from drifting apart:

- **Contract suite** ([`src/data/__contract__/`](../../src/data/__contract__/)) —
  shared behavioral assertions run against `WebDataLayer` (with a faked SDK
  client) and `InMemoryDataLayer`. Add a method or change a behavior and you add
  a contract case; both layers must satisfy it.
- **DTO parity** ([`src/data/tauri/dto-parity.test.ts`](../../src/data/tauri/)) —
  parses the Rust serde structs in [`src-tauri/src/dto.rs`](../../src-tauri/src/dto.rs)
  and the TS DTOs and fails if a Rust field isn't a real TS field, or a required
  TS field is missing. This is what lets the Rust side hand-write serde mirrors
  (serializing `camelCase`) instead of code-generating them, without silent
  drift.

## Working on the contract

Changing the contract is a four-part edit, by construction:

1. the interface + DTO in [`packages/contracts/src/`](../../packages/contracts/src/),
2. all implementations that support it — `WebDataLayer`, `InMemoryDataLayer`,
   and (for native) a Rust command + serde DTO in `src-tauri/`,
3. a case in the contract suite,
4. the hook/UI that consumes it.

If a method is genuinely one-runtime-only, the others must still implement it as
a typed "unsupported" refusal so the UI degrades identically everywhere (e.g.
push is stubbed on both web and native pending Sygnal).
