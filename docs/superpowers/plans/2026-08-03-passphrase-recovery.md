# Passphrase Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the "store this random recovery key" encryption-setup UX with a **strong recovery passphrase** (Matrix-standard passphrase-derived Secret Storage), keeping the key's high-entropy base58 form as the admin-mediated escrow. No new backend/infra.

**Architecture:** Both SDKs already support passphrase-derived 4S; we just supply the passphrase. Web: pass a passphrase to `createRecoveryKeyFromPassphrase(passphrase)` inside the `createSecretStorageKey` callback (`web-crypto-engine.ts:422`). Native: add `.with_passphrase(pass)` to `encryption().recovery().enable()` (`crypto.rs:276`). A passphrase-derived key still yields a base58 `encodedPrivateKey` — that becomes the hidden escrow (the value admin-mediated recovery uses). Restore accepts the passphrase (derive the key from the 4S `m.pbkdf2` descriptor) OR the base58 escrow key. An **enforced strength policy** is the load-bearing security control (4S has no server-side guess limit; a weak passphrase is offline-brute-forceable from the homeserver blob).

**Tech Stack:** matrix-js-sdk 41.8 (web), matrix-rust-sdk 0.17 (native), the three-layer data-layer abstraction, React + React Query, Vitest, Playwright (synapse project). New dep: a password-strength estimator (see Global Constraints).

## Global Constraints

- **Decided design** (`docs/pin-based-recovery-migration.md` Option C, + the 2026-08-03 stakeholder directive): Matrix-standard **passphrase**-derived 4S with an **enforced strength policy**; random recovery key retained as the **controlled escrow** fallback. **Never a short numeric PIN; never label it a "PIN."** True short-PIN (rate-limited SVR enclave) stays deferred until an accredited service exists.
- **Terminology:** UI copy says **"recovery passphrase"** (or "recovery phrase") everywhere — never "PIN," and retire "recovery code/key" from the primary flow. The base58 key survives only as an **"Advanced: recovery key"** escrow affordance.
- **Strength is the security control** (4S has no enclave/guess-limit; offline brute-force of the homeserver 4S blob must be infeasible). Enforce it at the **data-layer boundary** (`DataLayerError.of("InvalidInput", …)`, contract-tested) AND surface a UI strength meter. Chosen policy: **zxcvbn score ≥ 4 (the strongest tier) AND length ≥ 12** — a shared pure function so UI and every TS data-layer entry point use the identical gate. **Native (Rust) enforces the IDENTICAL policy** via a Rust `zxcvbn` crate (score ≥ 4 + length ≥ 12) — never a weaker floor — with a **shared accept/reject vector set** checked into both the TS and Rust suites to prove web/native parity (Codex #4). The gate is defense-in-depth: the UI blocks weak input, and each data-layer boundary (web, in-memory, and the native command itself) independently rejects it, so no direct `invoke`/call bypasses it. (A hand-rolled fallback with the same `passphraseStrength()` interface exists if the security owner rejects the zxcvbn dep for ATO reasons; flagged, plan proceeds with zxcvbn on both runtimes.)
- **Passphrase is memory-only** on BOTH runtimes — never persisted (web or native). It unlocks recovery/new-device only; it is NOT the reload mechanism (invisible-keys/device-id reuse is unchanged). Quick-unlock/biometric is a **separate deferred decision** — out of scope.
- **Do not reset key backup or wipe the crypto store as a side effect.** Existing-user migration is an explicit `changeRecoveryPassphrase` rotation (`setupNewSecretStorage: true`, `setupNewKeyBackup: false`) that re-encrypts cross-signing/backup secrets to a new passphrase-derived default SS key. This REPLACES the default key, so the user's previous recovery key stops working (both restore paths open only the current default) — the UI must warn them, and the new escrow is the new key's base58. Never route rotation through fresh `bootstrapEncryption` (it resets key backup, deleting all versions).
- **Escrow is not persisted by us** (`EncryptionBootstrapDTO.recoveryKey` is returned once, never stored). Admin-mediated re-provision is the ratified recovery path (`docs/crypto-recovery-and-archival-decision.md`) and its tooling is a separate, unbuilt track — this plan does not build admin tooling, only preserves the escrow value.
- **Contract stays symmetric across all three layers** (web / native / in-memory) + a contract case, per `data-layer.md`.
- **Gate commands:** `npm run lint`, `npm run typecheck`, `npm run test:coverage`, `npm run build`; Rust in `src-tauri/`: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`. Test layout: co-located `*.test.ts(x)`; `exactOptionalPropertyTypes` + `noUncheckedIndexedAccess`; no `as any`, no emojis, block bodies for void-returning arrows.
- **Branch:** a new `feat/passphrase-recovery` off the merge of `feat/org-sidebar` (or off main once org-sidebar merges — confirm with the user). Commit per task; do not push.

## Codex plan-review corrections (MUST follow — folded in below)

A crypto review caught six issues; the tasks below incorporate them. Summary so no implementer regresses them:

1. **(P0) Existing-user migration is a SEPARATE rotation, never fresh bootstrap.** Reusing `bootstrapEncryption`/`setUpSecretStorage` for an established account passes `setupNewKeyBackup: true`, which makes SDK 41.8 call `resetKeyBackup` and **delete all key-backup versions** (destructive). Rotation MUST use `setupNewSecretStorage: true` + `setupNewKeyBackup: false` and re-encrypt existing cross-signing/backup secrets to the new SS key. New contract method `changeRecoveryPassphrase` (Task 2) — do NOT overload fresh bootstrap.
2. **(P0) Native must stop auto-minting recovery at login.** `ensure_account_encryption` (`auth.rs:217` → `crypto.rs:273` `enable()` with no passphrase) currently enables recovery at login, which flips `needsBootstrap` false so the passphrase dialog never shows (or races the later rotate). Native login sets up cross-signing but MUST NOT enable recovery; recovery-enable waits for the passphrase from the UI, with synchronization around the pending setup (Task 5).
3. **(P1) The old key stops working through Chat's restore flow — but is not cryptographically revoked until cleanup.** Restore opens only the _current default_ 4S key, so after rotation the previous key can no longer restore (the product rule: warn existing users it's superseded; the escrow becomes the NEW key's base58). State this distinction consistently everywhere: the staged rotation leaves the old key's dual-encrypted ciphertext in place transiently, so the old key is **not cryptographically revoked until the post-switch cleanup deletes it** — it is merely unusable via the default-key restore path in the meantime.
4. **(P1) Enforce the SAME strength policy natively (Codex #4).** The TS zxcvbn gate is bypassable by any direct `invoke`. The Rust `bootstrap_encryption` / `change_recovery_passphrase` MUST enforce an **equivalent** policy — a Rust `zxcvbn` crate, **score ≥ 4 AND length ≥ 12**, identical to TS — NOT a weaker floor. A **shared accept/reject vector set** (the same passphrases checked into both the TS and Rust test suites) proves parity (Task 5).
5. **(P1) Restore must be fail-CLOSED on account data — BOTH runtimes, EXACT bounds (Codex #5).** `checkKey` returns `true` for a MAC-less descriptor, and account data is server-controlled. Before deriving/caching a key, **web (Task 4) AND native (Task 5)** MUST validate the default-key descriptor against these exact bounds, else reject `InvalidInput`:
   - `algorithm === "m.secret_storage.v1.aes-hmac-sha2"`; `iv` present, base64-decodes to 16 bytes; `mac` present, base64-decodes to **exactly 32 bytes** (not merely non-empty).
   - The `passphrase` block is **OPTIONAL** — a random/base58-only key has NO passphrase block, and that descriptor is VALID (the base58 restore path must accept it). Validate the block only when present; require it only when restoring _via passphrase_.
   - When present: `passphrase.algorithm === "m.pbkdf2"`; `passphrase.iterations` an **integer** in `[100_000, 5_000_000]`; `passphrase.salt` a plain **UTF-8 string** whose **UTF-8 byte length** is ≥ 16 and ≤ 64 (Matrix stores the PBKDF2 salt as a string, NOT base64 — do not base64-decode it); `passphrase.bits`, if present, `=== 256`.
   - A **shared malformed-descriptor vector set** (both runtimes reject each): no `mac`, no `iv`, `mac` not 32 bytes, wrong `algorithm`, `iterations: 1`, non-integer iterations, salt < 16 UTF-8 bytes, unknown passphrase algorithm. A legitimate random-key descriptor with **no passphrase block is ACCEPTED** for the base58 path.
6. **(P2 + review) ONE shared recovery-mutation lock — reject all concurrent mutations, retain no passphrase.** A single lock rejects any concurrent `bootstrapEncryption`/`changeRecoveryPassphrase` with `Conflict` (no passphrase comparison, no passphrase retained), PLUS a post-`await` active-session re-check and a pre-commit cross-device default-key guard (`getDefaultKeyId()` must still equal the captured `oldKeyId`) (Task 3 / Task 4a).

---

## File Structure

**New**

- `src/lib/passphrase-strength.ts` — pure `passphraseStrength(passphrase): PassphraseStrength` + `PASSPHRASE_MIN_SCORE`/`PASSPHRASE_MIN_LENGTH` (Task 1).
- `src/components/encryption/PassphraseSetupDialog.tsx` — "Create a recovery passphrase" (strength meter + confirm + advanced-reveal-key) (Task 7).
- `src/components/encryption/PassphraseField.tsx` — a passphrase input + live strength meter (shared by setup/change) (Task 6).

**Modified — contract + 3 layers**

- `packages/contracts/src/data-layer.ts` — `bootstrapEncryption(passphrase?: string)` (Task 2).
- `src/data/web/web-crypto-engine.ts` (`:405-437` bootstrap; passphrase derive) + `src/data/web/WebDataLayer.ts` (`:1036-1124` restore passphrase path; strength gate at `:1126-1154`) (Tasks 3, 4).
- `src-tauri/src/crypto.rs` (`:273-282` `.with_passphrase`) + `src-tauri/src/commands/encryption.rs` (thread passphrase) + `src-tauri/src/dto.rs` + `src/data/tauri/TauriDataLayer.ts` (`:182` binding + strength gate) (Task 5).
- `src/data/in-memory-data-layer.ts` (`:535-571` passphrase + strength) (Task 2).
- `src/data/__contract__/encryption-contract.ts` — passphrase cases (Task 2).

**Modified — UI**

- `src/hooks/encryption/useEncryption.ts` + `useRecoveryKeySetup.ts` — passphrase-aware bootstrap/restore, drop the auto-bootstrap for new users in favor of the setup dialog (Tasks 7, 8).
- `src/components/encryption/RecoveryKeyEntryDialog.tsx` — accept a passphrase (Task 8).
- `src/components/SettingsDialog.tsx` (EncryptionSection `:141-279`) — "Set/Change recovery passphrase" (existing-user migration) (Task 9).
- `src/components/encryption/RecoveryCodeDialog.tsx` + copy across the surfaces — passphrase terminology, escrow as "Advanced: recovery key" (Task 10).
- `e2e/synapse.ts` (`:83-99`) + `e2e/e2ee.spec.ts` — passphrase bootstrap + recover (Task 11).

---

## Phase 1 — Strength policy (the security control)

### Task 1: `passphrase-strength.ts` + dependency

**Files:** Create `src/lib/passphrase-strength.ts` + `src/lib/passphrase-strength.test.ts`; modify `package.json`.

**Interfaces:**

- Produces: `interface PassphraseStrength { score: 0|1|2|3|4; acceptable: boolean; warning?: string; suggestions: string[] }`; `passphraseStrength(passphrase: string, userInputs?: string[]): PassphraseStrength`; consts `PASSPHRASE_MIN_SCORE = 4`, `PASSPHRASE_MIN_LENGTH = 12`. `acceptable = score >= PASSPHRASE_MIN_SCORE && passphrase.length >= PASSPHRASE_MIN_LENGTH`. Consumed by the UI meter (Task 6) and every TS data-layer entry point (Tasks 2–5).

- [ ] **Step 1: add the dep.** `npm install @zxcvbn-ts/core @zxcvbn-ts/language-common @zxcvbn-ts/language-en` (the maintained, tree-shakeable TS port; smaller + typed vs the original `zxcvbn`). Verify they land in `dependencies`.
- [ ] **Step 2: Write failing tests.** `passphrase-strength.test.ts`: a short/common passphrase (`"password123"`) → `acceptable === false` and `score <= 2`; a long random passphrase (`"correct horse battery staple vault 7"`) → `acceptable === true`; a 11-char strong-charset string → `acceptable === false` (length floor); `userInputs` (e.g. the user id) is penalized. Run — expect FAIL (module missing).
- [ ] **Step 3: Implement.** Configure the zxcvbn-ts options once (common + en dictionaries + graphs) at module load; `passphraseStrength` runs `zxcvbn(passphrase, userInputs)` and maps `result.score`/`feedback`; apply the length floor. No React, no I/O.
- [ ] **Step 4: Run — PASS.** `npm run test -- src/lib/passphrase-strength.test.ts`.
- [ ] **Step 5: Commit.** `feat: passphrase strength policy (zxcvbn score>=4 + length floor)`.

---

## Phase 2 — Contract + in-memory + contract tests

### Task 2: passphrase param on the contract, in-memory impl, and contract cases

**Files:** `packages/contracts/src/data-layer.ts:124`; `src/data/in-memory-data-layer.ts:535-571`; `src/data/__contract__/encryption-contract.ts:52-82`.

**Interfaces:**

- Produces:
  - `bootstrapEncryption(passphrase: string): Promise<EncryptionBootstrapDTO>` — FRESH setup only (account not yet cross-signed / no 4S). Passphrase is **REQUIRED** and strength-checked (`InvalidInput` if not `acceptable`) → passphrase-derived default SS key; returned `recoveryKey` is that key's base58 escrow. **No public random-key path (Codex P1 #3):** a direct IPC/`invoke` with an empty/absent passphrase is rejected `InvalidInput`, so it can never recreate the invisible setup. Any residual random generation lives only in a separately-named, **non-IPC** internal helper (never on the contract, never a Tauri command).
  - **NEW `changeRecoveryPassphrase(passphrase: string): Promise<EncryptionBootstrapDTO>`** — ROTATION for an already-set-up account (Codex P0 #1). Strength-checked. Rotates the default SS key to passphrase-derived using `setupNewSecretStorage: true` + **`setupNewKeyBackup: false`** (re-encrypt the EXISTING cross-signing + backup secrets to the new key; do NOT reset key backup — that would delete every backup version). Returns the NEW key's base58 escrow. This REPLACES the default key: the previous recovery key stops working (Codex P1 #3).
  - `restoreEncryption(secret: string)` — signature unchanged; each layer accepts the **passphrase** OR the base58 escrow as `secret` (Tasks 4/5), and MUST validate the (server-controlled) 4S descriptor before trusting it (Codex P1 #5).
  - `EncryptionBootstrapDTO` shape unchanged (`{ recoveryKey: string | null }` carries the escrow key).

- [ ] **Step 1: Write the failing contract cases.** In `encryption-contract.ts`, add:

```ts
it("bootstrapEncryption with a weak passphrase is rejected", async () => {
  const layer = await harness.bootstrappable?.();
  if (!layer) return;
  await expect(layer.bootstrapEncryption("weak")).rejects.toMatchObject({ code: "InvalidInput" });
});
it("bootstrapEncryption with a strong passphrase sets up + returns the escrow key", async () => {
  const layer = await harness.bootstrappable?.();
  if (!layer) return;
  const r = await layer.bootstrapEncryption("correct horse battery staple vault 7");
  expect(r.recoveryKey).toBeTruthy();
  const s = await layer.getEncryptionState();
  expect(s.crossSigningReady && s.keyBackupEnabled).toBe(true);
});
```

- [ ] **Step 2: Run — FAIL** (type error: `bootstrapEncryption` takes no arg). `npm run typecheck`.
- [ ] **Step 3: Contract signature.** In `data-layer.ts:124`, change to `bootstrapEncryption(passphrase: string): Promise<EncryptionBootstrapDTO>;` (passphrase **REQUIRED** — no optional/random path) and add `changeRecoveryPassphrase(passphrase: string): Promise<EncryptionBootstrapDTO>;`. Doc-comment: always passphrase-derived, strength-enforced, returns the base58 escrow; an empty passphrase → `InvalidInput`.
- [ ] **Step 4: In-memory impl (BOTH methods).** In `in-memory-data-layer.ts`: `bootstrapEncryption(passphrase: string)` — passphrase REQUIRED; `if (!passphraseStrength(passphrase).acceptable) throw DataLayerError.of("InvalidInput", "Passphrase is too weak")`; else flip state ready and return a fake escrow `recoveryKey`. Add `changeRecoveryPassphrase(passphrase: string)` — same strength gate; requires an already-set-up state (else `Unsupported`); mints a NEW fake escrow and records the PRIOR key as superseded (a field the fake tracks) so `restoreEncryption(oldKey)` afterwards is rejected. (Import `passphraseStrength` from `../lib/passphrase-strength`.)
- [ ] **Step 4b: Contract cases are MANDATORY for every adapter (review tightening).** Remove the optional `harness.bootstrappable?.()` early-return pattern: `EncryptionHarness` requires `bootstrappable()` and `restorable()`, and in-memory + web + (via `TauriDataLayer` unit fakes where feasible) all provide them, so the passphrase cases RUN on every adapter — none silently skipped. Add these cases (all mandatory): weak passphrase rejected on both bootstrap and change; strong bootstrap sets up + returns escrow; `changeRecoveryPassphrase` rotates and `restoreEncryption(oldKey)` is then rejected (the single old-key rule); restore accepts the new passphrase.
- [ ] **Step 5: Run the contract suite.** `npm run test -- src/data/__contract__/contract.test.ts` — PASS for in-memory. (Web harness cases are enabled in Tasks 3–4a.)
- [ ] **Step 6: Commit.** `feat(contracts): required passphrase + changeRecoveryPassphrase + mandatory contract cases`.

---

## Phase 3 — Web layer

### Task 3: web passphrase bootstrap + strength gate

**Files:** `src/data/web/web-crypto-engine.ts:405-437`; `src/data/web/WebDataLayer.ts:1126-1154`; `src/data/web/WebDataLayer.encryption.test.ts`; the web contract harness in `contract.test.ts:1001-1056`.

**Interfaces:**

- Consumes: `passphraseStrength` (Task 1). Produces: `WebCryptoEngine.runBootstrap(passphrase: string)` and `setUpSecretStorage(crypto, client, passphrase: string)`; `WebDataLayer.bootstrapEncryption(passphrase: string)` gates strength (reject empty/weak) then delegates. **No random-key path** — `createRecoveryKeyFromPassphrase` is ALWAYS called with the passphrase.
- **Review — ONE shared recovery-mutation lock + session fence + cross-device rule.** A single lock guards ALL recovery mutations: while any `bootstrapEncryption`/`changeRecoveryPassphrase` is in flight, any other recovery mutation is **rejected** (`Conflict`). No passphrase comparison → **no passphrase is retained anywhere**. After EVERY `await` inside a mutation, re-check the active session/user id; if it changed, abort (`Unsupported`) without writing. **Cross-device rule:** because `store(name, secret, [keys])` REPLACES the per-secret ciphertext map, re-read `getDefaultKeyId()` immediately before the commit switch and abort if it is no longer the `oldKeyId` captured at the start (another device rotated first) — never clobber the winner.

- [ ] **Step 1: Write failing web tests.** In `WebDataLayer.encryption.test.ts`: bootstrap with a passphrase asserts `createRecoveryKeyFromPassphrase` was called **with the passphrase** (spy on the mock); bootstrap with a weak passphrase rejects `InvalidInput` before touching the SDK.
- [ ] **Step 2: Run — FAIL.**
- [ ] **Step 3: Gate + thread.** In `WebDataLayer.bootstrapEncryption` (`:1126`): `if (!passphraseStrength(passphrase, [this.userId ?? ""]).acceptable) throw DataLayerError.of("InvalidInput", "Passphrase is too weak")` (rejects empty AND weak). Pass `passphrase` into `cryptoEngine.runBootstrap(passphrase)`; thread to `setUpSecretStorage(crypto, client, passphrase)`; change line 422 to `await crypto.createRecoveryKeyFromPassphrase(passphrase)` — **always with the passphrase, no random branch**. `generated.encodedPrivateKey` is the escrow base58 → `recoveryKey`.
- [ ] **Step 4: Update the web contract harness** (`contract.test.ts:1029`) so the `createRecoveryKeyFromPassphrase` mock records its argument, and enable the two Task-2 cases for `webBootstrappable()`.
- [ ] **Step 5: Run — PASS.** `npm run test -- src/data/web/WebDataLayer.encryption.test.ts src/data/__contract__/contract.test.ts`.
- [ ] **Step 6: Commit.** `feat(web): passphrase-derived Secret Storage bootstrap + strength gate`.

### Task 4: web restore accepts a passphrase (fallback to base58 escrow key)

**Files:** `src/data/web/WebDataLayer.ts:1036-1124`; `WebDataLayer.encryption.test.ts`; web restorable harness (`contract.test.ts:1110-1140`).

**Interfaces:**

- Produces: `restoreEncryption(secret)` on web tries, in order: (1) if the default 4S key descriptor carries `passphrase` info (`m.pbkdf2` salt/iterations), derive a key from `secret` via `deriveRecoveryKeyFromPassphrase(secret, salt, iterations)` (matrix-js-sdk `crypto-api`) and `checkKey`; (2) else/otherwise fall back to `decodeRecoveryKey(secret.trim())` (the escrow base58 path, current behavior). On either success, proceed with the existing `cacheSecretStorageKey` → `bootstrapCrossSigning` → `restoreKeyBackup`.
- **Fail-closed (Codex P1 #5):** BEFORE deriving or caching a key, validate the (server-controlled) default-key descriptor against the **exact shared bounds in correction #5** (32-byte MAC, 16-byte iv; when restoring via passphrase the `m.pbkdf2` block with integer iterations 100k–5M and a 16–64-byte UTF-8 salt; the passphrase block is OPTIONAL and absent for a base58-only key) — because SDK `checkKey` returns `true` for a MAC-less descriptor. Reject an invalid descriptor with `InvalidInput`; never cache a key derived from one.

- [ ] **Step 1: Write failing tests.** In `WebDataLayer.encryption.test.ts`: restore with the correct passphrase (descriptor has passphrase info) succeeds; restore with the base58 escrow key still succeeds; a wrong passphrase → `InvalidInput`.
- [ ] **Step 2: Run — FAIL.**
- [ ] **Step 3: Implement** the passphrase-first, base58-fallback derivation in `restoreEncryption` (read the default key's `passphrase` descriptor via `secretStorage.getKey(keyId)` → the key info's `passphrase` block; use `deriveRecoveryKeyFromPassphrase`). Keep the local `checkKey` HMAC validation so a wrong secret is a clean `InvalidInput`, never a half-applied restore.
- [ ] **Step 4: Run — PASS.**
- [ ] **Step 5: Commit.** `feat(web): restore encryption with a passphrase (escrow key still works)`.

---

### Task 4a: web staged, interruption-safe `changeRecoveryPassphrase` rotation (Codex P0 #1/#2)

**Files:** `src/data/web/web-crypto-engine.ts` (new `rotateToPassphrase`), `src/data/web/WebDataLayer.ts` (`changeRecoveryPassphrase`), `WebDataLayer.encryption.test.ts`.

**Interfaces:** `WebDataLayer.changeRecoveryPassphrase(passphrase)` → strength-gated → `cryptoEngine.rotateToPassphrase(...)`. **NEVER** calls `bootstrapSecretStorage` (it resets key backup). Orchestrated from verified `client.secretStorage` primitives: `getDefaultKeyId()`, `addKey(algorithm, opts, keyId?)` (adds WITHOUT default), `get(name)`, `store(name, secret, keys?: string[])` (targets specific key ids), `isStored(name)`, `setDefaultKeyId(keyId)`; plus `crypto.createRecoveryKeyFromPassphrase(passphrase)` and `crypto.getKeyBackupInfo()?.version`.

**Staged algorithm — the ONLY commit point is the default switch (step 7):**

1. `oldKeyId = await ss.getDefaultKeyId()` — if none, throw `Unsupported` (this is rotation, not fresh setup → route to `bootstrapEncryption`).
2. `backupBefore = (await crypto.getKeyBackupInfo())?.version` — record; must be unchanged at the end.
3. `gen = await crypto.createRecoveryKeyFromPassphrase(passphrase)`; `{ keyId: newKeyId } = await ss.addKey("m.secret_storage.v1.aes-hmac-sha2", { passphrase: gen.keyInfo?.passphrase, key: gen.privateKey, name: "Recovery passphrase" })` — added, NOT default.
4. For each `name` in `["m.cross_signing.master","m.cross_signing.self_signing","m.cross_signing.user_signing","m.megolm_backup.v1"]`: `secret = await ss.get(name)` (plaintext via the cached old default key); if `secret != null` → `await ss.store(name, secret, [oldKeyId, newKeyId])` (stored under BOTH — old ciphertext preserved).
5. **VERIFY under the NEW key specifically** — a re-`get` through the still-old default would just return the old copy and prove nothing. Cache the new key (`cacheSecretStorageKey(newKeyId, gen.privateKey)`) and, with the `getSecretStorageKey` callback providing ONLY `newKeyId`, read each secret's `encrypted[newKeyId]` entry and confirm it decrypts to the original plaintext AND `Object.keys(await ss.isStored(name) ?? {}).includes(newKeyId)`. Any required secret missing/mismatched → **THROW (abort)**: default still `oldKeyId`, nothing switched, old key fully recovers.
6. Confirm `(await crypto.getKeyBackupInfo())?.version === backupBefore` — else **THROW** (never proceed if the backup version moved; guards against an accidental `resetKeyBackup`). **Cross-device guard:** re-read `getDefaultKeyId()` and abort if it is no longer `oldKeyId` (another device rotated first).
7. **COMMIT:** `await ss.setDefaultKeyId(newKeyId)`.
   7b. **Post-switch clean recovery check:** with ONLY the new key cached (default now `newKeyId`), `get(name)` each required secret and confirm it decrypts — a clean recovery via the new key alone — before returning success. (If this fails, the account is still recoverable via the new key material just verified in step 5; surface an error, do not roll back the default.)
8. **Cleanup (post-commit, best-effort):** re-`store` each secret under `[newKeyId]` only and delete the old key's descriptor account-data event. A cleanup failure is **non-fatal** — the new key is already the working default; log and leave stale old ciphertext (it can never restore, since restore opens only the default).

**Interruption safety:** abort before step 7 → `oldKeyId` remains default → the OLD passphrase/key still recovers everything (retry safe). Abort after step 7 → the NEW passphrase recovers; stale old ciphertext is inert. Return the new key's base58 (`gen.encodedPrivateKey`) as the escrow. Expose an injectable `onStage?(stage: "added"|"restored"|"switched"): void | Promise<void>` seam so Task 11 Spec C can throw at stages (i) after addKey, (ii) after verify/before switch, (iii) after switch/before cleanup.

- [ ] **Step 1: Write failing tests** (against the encryption test harness): rotation stores all four secrets under the new key, keeps the backup version, switches the default, returns the new escrow; abort at "added" and "restored" leaves the OLD default + OLD key working with no data loss; abort at "switched" leaves the NEW key working; a failed/missing required-secret re-store aborts WITHOUT switching the default.
- [ ] **Step 2: Run — FAIL.**
- [ ] **Step 3: Implement** `rotateToPassphrase` (+ the strength gate in `changeRecoveryPassphrase`).
- [ ] **Step 4: Run — PASS**, `npm run typecheck`, lint.
- [ ] **Step 5: Commit** `feat(web): staged interruption-safe recovery-passphrase rotation`.

## Phase 4 — Native layer

### Task 5: native `.with_passphrase` + strength gate in the Tauri binding

**Files:** `src-tauri/src/crypto.rs:199-283`; `src-tauri/src/commands/encryption.rs:10-23`; `src-tauri/src/commands/auth.rs:217-227`; `src-tauri/src/state.rs`; `src/data/tauri/TauriDataLayer.ts:182`.

**Interfaces:**

- Produces: native bootstrap uses `encryption().recovery().enable().with_passphrase(&passphrase)`; `restore_encryption` already accepts a passphrase (matrix-sdk `recover()` opens a secret store from "a passphrase or a Base58 secret" — no change to restore). Native `change_recovery_passphrase` rotates via the SDK with the passphrase and MUST NOT wipe/reset the persisted SQLite crypto store.
- **Codex P0 #2 — stop the login auto-mint.** `ensure_account_encryption` (`auth.rs:217` → `crypto.rs:273`) currently calls `recovery().enable()` (random key) at login, flipping `needsBootstrap` false so the passphrase dialog never shows (or races the rotate). Change it to set up cross-signing but NOT enable recovery; move `recovery().enable().with_passphrase()` into `bootstrap_encryption(passphrase)` driven by the passphrase UI, and update the `state.rs` pending-setup synchronization so bootstrap waits for cross-signing then performs the passphrase enable itself.
- **Codex P1 #4 — enforce the SAME strength policy natively.** The TS zxcvbn gate in `TauriDataLayer` is bypassable by a direct `invoke`. The Rust `bootstrap_encryption` / `change_recovery_passphrase` MUST enforce the IDENTICAL policy via a Rust `zxcvbn` crate — **score ≥ 4 AND length ≥ 12**, not a weaker floor — in a `passphrase_acceptable(&str) -> bool` helper, unit-tested against the SAME accept/reject vectors as the TS suite (a shared vectors file). TS keeps the meter for UX; Rust is the non-bypassable backstop with equal strength.
- **Native rotation via `reset_key().with_passphrase()` (Codex #1/#5) — REQUIRED, not deferred.** VERIFIED against the installed matrix-rust-sdk 0.17: `recovery().reset_key().with_passphrase(&passphrase)` (`src/encryption/recovery/futures.rs:181`) creates the new descriptor, exports the secrets while PRESERVING old ciphertext, and switches the default LAST — it does NOT recreate the key backup. Native `change_recovery_passphrase` uses this path directly (no manual orchestration, no follow-up defer). Add a Rust test asserting the key-backup version is unchanged across the rotation and the new passphrase recovers. Native `restore_encryption` MUST ALSO validate the descriptor against the exact bounds in correction #5 before `recover()` (add explicit checks; do not assume `open_secret_store` is fail-closed).

- [ ] **Step 1: Defer login mint + require passphrase.** In `ensure_account_encryption` (`auth.rs:217`), set up cross-signing but STOP calling `recovery().enable()` at login. `bootstrap_encryption(passphrase: String)` (REQUIRED — not `Option`) performs `recovery().enable().with_passphrase(&passphrase)` on demand; `change_recovery_passphrase(passphrase: String)` performs `recovery().reset_key().with_passphrase(&passphrase)`. Add Rust `passphrase_acceptable(&str)` (a `zxcvbn` crate, score ≥ 4 + length ≥ 12) and `descriptor_meets_bounds(...)` helpers, unit-tested against the shared vector files. Update `state.rs` pending-setup sync so bootstrap waits for cross-signing then performs the passphrase enable itself.
- [ ] **Step 2: Run — FAIL** (`cargo test` the new helper).
- [ ] **Step 3: Implement** the required-`String` plumbing through `encryption.rs` (`bootstrap_encryption` + new `change_recovery_passphrase`, both registered in `lib.rs`), the native strength + descriptor gates (reject BEFORE any SDK call), the login-defer in `auth.rs`/`state.rs`, and native `restore_encryption` descriptor validation. In `TauriDataLayer.ts`, add the TS strength gate, the `changeRecoveryPassphrase` binding (`invoke("change_recovery_passphrase", { passphrase })`), and `bootstrapEncryption(passphrase)` → `invoke(..., { passphrase })`.
- [ ] **Step 4: Rust gates.** In `src-tauri/`: `cargo fmt --check` (your files), `cargo clippy --all-targets -- -D warnings`, `cargo test`.
- [ ] **Step 5: Commit.** `feat(tauri): passphrase-derived recovery (with_passphrase) + strength gate in binding`.

---

## Phase 5 — UI

### Task 6: `PassphraseField` (input + live strength meter)

**Files:** Create `src/components/encryption/PassphraseField.tsx` + test.
**Interfaces:** Produces `<PassphraseField value onChange userInputs? label />` rendering a password input + a live meter driven by `passphraseStrength`, exposing `acceptable` via an `onValidityChange` callback (or deriving it in the parent). No emoji; strength shown as labeled bars + the top suggestion.

- [ ] Steps: failing test (weak input shows "too weak" + not acceptable; strong shows acceptable) → implement → pass → commit `feat(ui): PassphraseField with strength meter`.

### Task 7: new-user "Create a recovery passphrase" flow

**Files:** Create `src/components/encryption/PassphraseSetupDialog.tsx` + test; `src/hooks/encryption/useRecoveryKeySetup.ts:150-153` (replace the silent auto-bootstrap for the needs-bootstrap case with opening the setup dialog); `src/components/Shell.tsx:437-442` (render it).

**Interfaces:** Produces a dialog: `PassphraseField` (must be `acceptable`) + confirm-passphrase match → calls `bootstrapEncryption(passphrase)`; on success shows an **"Advanced: reveal recovery key"** disclosure carrying the returned base58 escrow (collapsed by default; the everyday user just remembers the passphrase). Replaces the "Save your recovery code" first-run surface for NEW setups. The invisible auto-bootstrap no longer mints a bare random key for new users.

- [ ] Steps: failing test (weak passphrase blocks submit; mismatch blocks; success calls `bootstrapEncryption` with the passphrase and reveals the escrow only under Advanced) → implement → wire into `useRecoveryKeySetup` + Shell → pass → typecheck → commit `feat(ui): create-recovery-passphrase setup flow`.

### Task 8: recover-on-new-device with a passphrase

**Files:** `src/components/encryption/RecoveryKeyEntryDialog.tsx`; `src/hooks/encryption/useRecoveryKeySetup.ts:202-210`; test.
**Interfaces:** Relabel to "Enter your recovery passphrase," accept the passphrase, pass to `restoreEncryption`. Keep an "Advanced: use a recovery key instead" affordance for the escrow base58 (both route to `restoreEncryption`, which now accepts either — Task 4/5).

- [ ] Steps: failing test (submitting a passphrase calls `restoreEncryption` with it; advanced path accepts a key) → implement → pass → commit `feat(ui): recover with a passphrase on a new device`.

### Task 9: Settings — set/change recovery passphrase (existing-user rotation)

**Files:** `src/components/SettingsDialog.tsx:141-279` (EncryptionSection); test.
**Interfaces:** In the **already-set-up** branch, add "Change recovery passphrase" → calls **`changeRecoveryPassphrase(passphrase)`** (the rotation op from Task 2 — NOT `bootstrapEncryption`, which would delete key backups; Codex P0 #1). The confirm dialog MUST warn: **"This replaces your current recovery — your previous recovery key will stop working."** (Codex P1 #3 — do NOT claim the old key stays valid.) On success, reveal the NEW base58 escrow behind "Advanced: recovery key." A legacy account with no 4S at all uses the fresh `bootstrapEncryption(passphrase)` setup flow (Task 7) instead.

- [ ] Steps: failing test (change flow calls `changeRecoveryPassphrase` with the new passphrase; the destructive-warning copy is present) → implement → pass → commit `feat(ui): change recovery passphrase (non-destructive SS-key rotation) in Settings`.

### Task 10: terminology + escrow-as-advanced copy sweep

**Files:** `RecoveryCodeDialog.tsx`, `RecoveryKeyEntryDialog.tsx`, `SettingsDialog.tsx`, `AccountMenu.tsx`, `DevicesDialog.tsx`, `e2e/synapse.ts` copy expectations; plus any test asserting the old strings.
**Interfaces:** "recovery code/key" → "recovery passphrase" in every primary surface; NEVER "PIN." The base58 key appears only behind "Advanced: recovery key." A guard test asserts no user-facing "recovery code" / "PIN" remains in the encryption surfaces.

- [ ] Steps: failing guard test → sweep the exact strings → update dependent tests → pass → commit `feat(ui): recovery-passphrase terminology sweep (no "PIN", key demoted to Advanced)`.

---

## Phase 6 — E2E + gates

### Task 11: synapse e2e — fresh setup, recovery, AND the dangerous migration (Codex #6)

**Files:** `e2e/synapse.ts:83-99` (signInFreshUser sets a passphrase instead of acknowledging a random code); `e2e/e2ee.spec.ts` (new specs).

- [ ] **Spec A — fresh setup + recover:** `signInFreshUser` drives PassphraseSetupDialog with a strong passphrase (returns it); a fresh browser context recovers with that passphrase and reads encrypted history.
- [ ] **Spec B — the migration (REQUIRED, this is the risky path):** start from an account that already has a random-key 4S + a key backup with encrypted history; **record the key-backup `version`**; perform `changeRecoveryPassphrase(newPassphrase)`; assert (1) the **backup version is unchanged**, (2) the encrypted **history is still decryptable in the SAME session**, (3) a **fresh browser context recovers with the NEW passphrase** and reads history, and (4) `restoreEncryption(oldRandomKey)` in that fresh context is **rejected** (old key superseded).
- [ ] **Spec C — failure injection around each rotation stage:** simulate a failure/abort after (i) the new key is added but before secrets are re-stored, (ii) after secrets re-stored but before the default switch, and (iii) after the switch but before old-key cleanup; assert that in cases (i)/(ii) the OLD passphrase/key still fully recovers (no data loss, default unchanged), and in case (iii) the NEW passphrase recovers. (Drive the abort via a test seam in the staged-rotation orchestration — Task 3a.)
- [ ] Run `npm run e2e -- e2ee` (self-skips without Synapse — report which specs actually ran) → commit `test(e2e): passphrase setup, recovery, and interruption-safe rotation migration`.

### Task 12: full gates

- [ ] `npm run lint`, `npm run typecheck`, `npm run test:coverage`, `npm run build`; `src-tauri/` `cargo fmt --check` (your files) + `cargo clippy --all-targets -- -D warnings` + `cargo test`; `dto-parity`; prettier-format the new/changed files. Fix org-passphrase fallout only (leave the pre-existing repo drift documented for the org-sidebar branch). Commit `chore: green gates for passphrase recovery`.

---

## Self-Review

**Spec coverage:** passphrase-derived 4S (Tasks 3/5) ✓; strength policy as the security control, enforced at the data-layer boundary + UI meter (Tasks 1,2,3,5,6) ✓; escrow retained as base58 behind Advanced (Tasks 2,7,8,9) ✓; restore by passphrase-or-key (Tasks 4,5,8) ✓; existing-user migration via Settings re-key (Task 9) ✓; no "PIN" terminology (Task 10) ✓; passphrase memory-only, no store re-key side effects, quick-unlock out of scope (Global Constraints, enforced by not persisting + not calling reset) ✓; contract symmetry + cases (Task 2) ✓; e2e (Task 11) ✓.

**Resolved rules (single source of truth — Codex P2 #7):**

- **Strength policy** = zxcvbn score ≥ 4 AND length ≥ 12, enforced **identically** on web (TS) and native (Rust `zxcvbn` crate), verified by a **shared accept/reject vector set** both runtimes must pass. No weaker native floor.
- **Old-key rule** = after a successful `changeRecoveryPassphrase` rotation, the previous recovery key **STOPS working** (superseded). Tested at the product boundary: `restoreEncryption(oldKey)` after rotation → rejected. This is the ONE product rule everywhere in this plan. It is distinct from the staged-migration _implementation detail_ that old-key ciphertext may linger in account data until post-switch cleanup — that lingering never makes the old key usable for restore. (Replaces the earlier line that wrongly said the old key stays valid.)

**Crypto-critical tasks to give Codex an extra review pass:** **Task 4a (staged rotation — HIGHEST risk: interruption-safety, backup version unchanged, old key superseded)**; Task 3 (passphrase reaches `createRecoveryKeyFromPassphrase`, escrow still emitted, single-flight rejects conflicts and holds no raw passphrase); Task 4 (restore fail-CLOSED on the server-controlled descriptor, never half-applies); Task 5 (native login defer, native rotation confirmed non-destructive to key backup, native strength parity via shared vectors); Task 9 (routes to `changeRecoveryPassphrase`, never fresh bootstrap).
