# E2EE and the data-at-rest posture

Encryption and the at-rest rules are the same story told from two ends:
messages must be **unreadable to the server and to disk**, while the deployment
must still meet **federal-records / FOIA obligations**. This page explains how
those are reconciled. The ratified decisions live in the linked design docs;
this is the architectural summary.

## E2EE is on by default

Rooms use Matrix E2EE (Olm for device-to-device key exchange, Megolm for room
messages). No custom cryptography is written anywhere — both runtimes use the
official Matrix Rust crypto:

- **Web**: `matrix-js-sdk` with the WASM build of the Rust crypto
  (`@matrix-org/matrix-sdk-crypto-wasm`). This has a sharp edge worth knowing:
  Vite's dep pre-bundling breaks the WASM's `new URL(...)` asset resolution, so
  it's excluded via `optimizeDeps.exclude` in
  [`vite.config.ts`](../../vite.config.ts). A regression here is invisible to
  Node tests — only a real browser loads the WASM the way a browser does — which
  is exactly why the [`synapse` e2e project](testing-and-ci.md) exists.
- **Native**: `matrix-rust-sdk`'s crypto directly, with a persistent sqlite
  store.
- **Compliance archival**: the same official rust-sdk crypto, via `matrix-bot-sdk`.

## Invisible keys (Signal-style UX)

Key management is designed to be invisible to the user, not a ceremony:

- On first sign-in, the app **bootstraps cross-signing** and enables key backup,
  then shows a **recovery code exactly once** (the "Save your recovery code"
  surface — which, notably, only appears if crypto actually initialized in the
  browser and the bootstrap reached the server; it doubles as the e2e crypto
  assertion).
- Repeat logins **reuse the remembered `device_id`** and its persisted crypto
  store (native) so the user isn't re-verifying devices or re-entering keys — an
  "invisible reload."
- Recovery from a lost device/code is **admin-mediated re-provision**, not a
  self-service destructive reset (the SDK's delete-before-auth semantics are why
  a raw reset is deliberately not exposed). See
  [crypto-recovery-and-archival-decision](../crypto-recovery-and-archival-decision.md).

## The at-rest posture: "protect at rest, not store nothing"

The governing decision ([data-at-rest-posture](../data-at-rest-posture.md),
approved 2026-07-05) is that CUI/credentials must be **protected** at rest, not
that the app must be stateless. The two runtimes land differently because their
trust domains differ:

|                                       | Web (browser)                         | Native (desktop)                                   |
| ------------------------------------- | ------------------------------------- | -------------------------------------------------- |
| **Sync state**                        | `MemoryStore` — JS heap only          | rust-sdk store (sqlite)                            |
| **Session / access token**            | memory only (reload re-authenticates) | OS **keychain** (release) / `0600` temp file (dev) |
| **Crypto store (device/Megolm keys)** | **IndexedDB** — the one carve-out     | sqlite crypto store                                |
| **Audit (in-session view)**           | JS heap only                          | reuses the shared recorder                         |

The **browser crypto-store carve-out** is deliberate and documented
([crypto-store-at-rest-decision](../crypto-store-at-rest-decision.md)): the store
is protected by full-disk encryption, **not** app-layer-encrypted. Persisting the
(non-secret) keys is what enables an invisible reload; the tradeoff is captured as
a Medium audit finding with the rationale, and a native build layers an OS-keychain
`storageKey` on top. Everything else in the browser — the token, sync state,
outbound queue, search index — stays memory-only, which is why some features
(persistent search index, offline outbound queue) are explicitly **blocked** on an
at-rest sign-off rather than shipped.

## Reconciling E2EE with federal-records obligations

Pure E2EE with no decryption path is **non-compliant** for official-business
messaging: the Federal Records Act + NARA GRS 6.1 ("Capstone") + FOIA/litigation
holds require that records be preservable and producible — you cannot produce
what no one can read. The resolution keeps E2EE intact while making recording
**honest and disclosed**:

- A **transparent compliance archival member** — the Element "Audit Bot" pattern.
  A declared, un-hideable room member (a service account) that, _because it is a
  real member_, legitimately receives the Megolm keys and writes decrypted content
  to a tamper-evident WORM archive. No backdoor, no silent escrow key: keys still
  go only to declared members, and the recording is visible in the member list.
- This **extends the audit trail** ([audit-trail-architecture](../audit-trail-architecture.md))
  from action-metadata to message content. The authoritative record is
  server-side (Synapse → SIEM, WORM); an in-session browser recorder is a
  non-authoritative convenience view.
- The build lives in [`archival-bot/`](../../archival-bot/) — a standalone Node
  service (see its README). Server/infra pieces (auto-invite policy, the WORM
  sink) and a small client "recorded for compliance" indicator remain; scope
  dials (which rooms, whether DMs, retention tier) are an AO / records-officer
  decision. Full rationale + sources:
  [crypto-recovery-and-archival-decision](../crypto-recovery-and-archival-decision.md).

## Related decisions

- [data-at-rest-posture.md](../data-at-rest-posture.md) — the governing posture.
- [crypto-store-at-rest-decision.md](../crypto-store-at-rest-decision.md) — the
  IndexedDB crypto carve-out.
- [crypto-recovery-and-archival-decision.md](../crypto-recovery-and-archival-decision.md)
  — admin-mediated recovery + the archival member.
- [audit-trail-architecture.md](../audit-trail-architecture.md) — the audit
  record-of-record.
- [security-scanning.md](../security-scanning.md) — supply-chain / CVE posture.
