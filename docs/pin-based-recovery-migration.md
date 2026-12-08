# Recovery UX: migrate from a stored recovery key to a Signal-style PIN

**Status: PROPOSAL — awaiting decision.** This plans a UX migration; it also
flags a security decision that must be made _before_ building, because the naive
version is not safe for CUI.

## Motivation

Today, first-time encryption setup generates a random **recovery key** and shows
it once ("Save your recovery code"). Making the user store a high-entropy string
is real, error-prone work — people lose it, screenshot it insecurely, or never
save it. Signal solves this with a **PIN**: the user remembers a short secret,
not a random key. We want the same "remember a PIN, don't file a key" experience.

## The catch (read this first)

**A short PIN is only safe the way Signal makes it safe — and Matrix does not
provide that mechanism out of the box.**

Signal's PIN is protected by **Secure Value Recovery (SVR)**: the PIN is stretched
client-side, but the actual secret lives in a **hardware enclave** (SGX / Nitro)
on the server that (a) enforces a **guess limit** — ~10 tries, then it destroys
the secret — and (b) is **remotely attested** so the operator can't read it. The
real key is high-entropy; the PIN only _authorizes the enclave to release it_.
That rate-limit is what makes a 4-digit PIN acceptable.

Matrix's built-in recovery (4S / SSSS) has **no enclave and no server-side guess
limit**. The encrypted cross-signing + key-backup secrets sit on the homeserver.
If we simply derive the 4S key from a PIN with a client-side KDF, then **anyone
who can read the homeserver's account data can brute-force a short PIN offline**.
A 6-digit PIN is ~20 bits — broken in seconds. For CUI keys, that is
unacceptable.

**Consequence:** we can improve the UX now with a **passphrase** (Option A/C
below), but a genuine short **numeric PIN** requires standing up an SVR-equivalent
(Option B), which is a large infrastructure + accreditation effort.

## Options

### Option A — Passphrase-derived 4S (standard Matrix, low effort)

Attach a **passphrase** to Secret Storage: the 4S key is derived from the
passphrase via PBKDF2 (`m.pbkdf2`, salted, high iteration count) — this is native
to `matrix-js-sdk` and `matrix-rust-sdk` (`bootstrapSecretStorage` accepts a
passphrase; recovery accepts it too). The encrypted secrets stay on the
homeserver as today.

- **Pros:** minimal infra; standard Matrix (Element and other clients can still
  recover); works on web + native identically; interoperable.
- **Cons:** security = **passphrase entropy only**. The blob is offline-brute-
  forceable by a malicious/compromised server, so a weak/short secret is unsafe.
  This is **not** "PIN-grade" safety.
- **Verdict:** acceptable **only with a strong-passphrase policy** (enforced
  length/entropy — a passphrase, not a 4-digit PIN). Good UX win over a random
  key; honest about not being a short PIN.

### Option B — True SVR (rate-limited enclave; genuine short PIN)

Stand up a Secure Value Recovery service: high-entropy key in an attested enclave
(SGX / AWS Nitro / an HSM-backed rate-limiter), released only on correct PIN
within a guess budget.

- **Pros:** short PINs are genuinely safe; matches Signal's guarantees.
- **Cons:** **major lift** — enclave hardware + remote attestation, a new
  server-side service, operational complexity, and — in a DoD/IL‑4 context — its
  own **accreditation**. Not a Matrix-standard component. Highest cost by far.
- **Verdict:** the only path to a real 4-digit PIN. Track as a separate infra
  initiative; do not gate the UX win on it.

### Option C — Hybrid (recommended)

Ship the UX improvement now, keep the door open to Option B:

1. **Default flow:** the user sets a **recovery passphrase** (framed as a
   "recovery PIN/passphrase" with a **strength requirement**), 4S passphrase-
   derived (Option A). No more "store this random key" for the common case.
2. **Escrow / fallback:** still generate the random recovery key under the hood
   and keep it as the **admin-mediated recovery** path (already the
   [ratified recovery mechanism](crypto-recovery-and-archival-decision.md)) — so a
   forgotten passphrase is an admin re-provision, not permanent data loss.
3. **Future:** if an SVR (Option B) is accredited, the same client UX ("enter your
   PIN") points at the enclave instead of a client-side KDF, allowing a genuinely
   short PIN — with little client-side rework.

This gives the everyday "remember a PIN" experience, stays Matrix-standard, and
does not weaken the CUI posture (the strength policy + admin backstop carry the
security, not a guessable short secret).

## How it fits the existing architecture

- **Contract change** ([data-layer.md](architecture/data-layer.md)): the
  encryption methods (`bootstrapEncryption` / `restoreEncryption`, see
  [`shared-types/data-layer.ts`](../shared-types/data-layer.ts)) gain a
  passphrase path. That means implementing it in **all three layers** — web
  (`matrix-js-sdk` passphrase SSSS), native (`matrix-rust-sdk` passphrase secret
  storage), and the in-memory fake — plus a **contract case**.
- **Invisible keys are unaffected** ([e2ee-and-data-at-rest.md](architecture/e2ee-and-data-at-rest.md)):
  the passphrase is needed only for a **new device / recovery**, not every login;
  device-id reuse still makes normal reloads invisible.
- **IL‑4 at-rest:** the passphrase MUST stay **memory-only** — never persisted on
  web, and not stashed on native either. (A "quick-unlock with Face ID" variant is
  a _separate, already-deferred_ data-at-rest decision — see
  [data-at-rest-posture.md](data-at-rest-posture.md); do not fold it into this
  change.)
- **Admin-mediated recovery** stays the backstop for a forgotten passphrase.
- **Compliance archival member** is unaffected — keys are still shared only to
  declared members.

## Migration for existing users

- **New users:** first-login bootstrap **prompts for a passphrase** instead of
  displaying a generated key; the generated key becomes the hidden escrow.
- **Existing users** (already bootstrapped with a recovery key): a Settings action
  — "Set a recovery PIN/passphrase" — attaches a passphrase-derived key to the
  existing default Secret Storage key (re-key, not re-bootstrap), so their
  cross-signing/backup are unchanged. Their old recovery key keeps working.

## Build slices (once an option is chosen)

1. **Contract**: add the passphrase parameter to bootstrap/restore; keep escrow
   key generation. Contract cases for "bootstrap with passphrase" and "restore
   with passphrase".
2. **Web layer**: passphrase SSSS via `matrix-js-sdk`.
3. **Native layer**: passphrase secret storage via `matrix-rust-sdk`.
4. **Policy**: enforce a **minimum passphrase strength** (the load-bearing
   security control for Option A/C — reject weak/short secrets). Surface a
   strength meter.
5. **UI**: replace "Save your recovery code" with "Create a recovery
   PIN/passphrase"; add "Recover with your PIN" on a new device; add Settings →
   "Change recovery PIN". Keep an "advanced: show recovery key" affordance for the
   escrow path.
6. **Tests**: contract cases; a `synapse` e2e (bootstrap with passphrase → fresh
   browser context → recover with the passphrase → read history); live
   verification on both layers.
7. **(Deferred)** Option B / SVR as a separate infra track for a true short PIN.

## Open questions (the decisions to make before building)

1. **Strong passphrase now, or invest in SVR for a real PIN?** For IL‑4, the
   likely answer is **Option C with a strong-passphrase policy now**, and treat
   SVR as a future infra initiative — but this is an AO / security-owner call, not
   a client decision.
2. **Minimum passphrase strength** — the exact policy (length / entropy /
   dictionary checks). Must be strong enough that an offline brute-force of the
   homeserver blob is infeasible.
3. **Escrow-key handling** — keep it fully hidden (admin-recovery only) or offer
   an "advanced, show my recovery key" opt-out.

## References

- [crypto-recovery-and-archival-decision.md](crypto-recovery-and-archival-decision.md)
  — admin-mediated recovery (the forgotten-PIN backstop) + the archival member.
- [data-at-rest-posture.md](data-at-rest-posture.md) — why the passphrase stays
  memory-only, and why quick-unlock is a separate decision.
- [architecture/e2ee-and-data-at-rest.md](architecture/e2ee-and-data-at-rest.md)
  — the current invisible-keys / recovery model.
- Matrix [Secret Storage (SSSS / 4S)](https://spec.matrix.org/latest/client-server-api/#secret-storage)
  — the `m.pbkdf2` passphrase mechanism.
- Signal [Secure Value Recovery](https://signal.org/blog/secure-value-recovery/)
  — the enclave + guess-limit model a real short PIN needs.
