# Decision: E2EE crypto store at rest (IndexedDB)

**Date:** 2026-07-03
**Status:** Recommended posture recorded; **formal ATO risk-acceptance sign-off is an org step** (this doc is the technical basis for it).
**Addresses:** Audit #2 (2026-07-02) — the one **Medium** finding.

## Finding

The persisted Rust crypto store is opened via `initRustCrypto({ useIndexedDB: true })`
with **no `storageKey`/`storagePassword`** (`src/data/web/WebDataLayer.ts`, crypto
init). Per the SDK contract, that means the IndexedDB crypto store — Olm/Megolm
sessions and the cross-signing + key-backup key cache — is **not encrypted at the
application layer**. At rest it is protected only by **browser origin isolation +
OS full-disk encryption (FDE)**. The `e2ee-decision` wording "persist _encrypted_
keys on-device" overstated the implemented state; this records the real posture.

## Options considered

- **(A) Accept as an FDE-mitigated ATO residual (chosen).** DoD endpoints already
  mandate full-disk encryption (BitLocker / FileVault under the relevant STIGs) —
  the control that covers data-at-rest in browser storage. Record it as a
  documented, FDE-mitigated residual in the ATO boundary. **Zero code.**
- **(B) Encrypt the store at the app layer with a `storageKey`.** On the **web**
  there is no OS keystore to derive a key from: it would need a user passphrase
  (which breaks the invisible-reload UX — a core E2EE UX decision) or WebAuthn PRF
  (complex, patchy support). A real OS-keychain-backed key only exists on a
  **native/Tauri** build.

## Decision

**Adopt (A) now**, and **defer real app-layer encryption to the native/Tauri
build** (where an OS keychain exists). Rationale:

- FDE is a mandated endpoint control in the target environment, so the residual is
  genuinely mitigated, not merely accepted.
- (B) on the web trades the residual for either a worse UX (passphrase on every
  reload, contra the invisible-key UX) or a fragile dependency (WebAuthn PRF).
- This is consistent with the other native-gated deferrals: quick-unlock / Face ID
  and the persisted search index both wait on the same native OS-keychain +
  data-at-rest sign-off. See `il4-no-at-rest-persistence` and `e2ee-decision`.

## Conditions / revisit triggers

- **Revisit if the endpoint-FDE assumption weakens** (e.g. deployment to endpoints
  without enforced FDE) — then app-layer encryption becomes required, not optional.
- The native/Tauri build **must** ship an OS-keychain-derived `storageKey` (this is
  a requirement on that milestone, not a nice-to-have).
- The `e2ee-decision` memory + any ATO artifacts should describe the store as
  "FDE-protected, not app-layer-encrypted" — not "encrypted keys on-device".

## Where this is enforced / recorded

- Code comment at the `initRustCrypto` call site (`src/data/web/WebDataLayer.ts`).
- Memory `crypto-store-at-rest-decision`.
- ROADMAP (M6/native + the audit follow-ups).
