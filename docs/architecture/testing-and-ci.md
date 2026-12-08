# Testing & CI

Testing is layered to match the architecture: the more a bug depends on real
integration (a browser, real crypto, a homeserver), the closer the test runs to
that reality. CI runs the fast layers on every push and self-skips the ones that
need a live server.

## The test pyramid

**1. Unit + component (Vitest, jsdom).** The bulk — ~1,700 tests. Components are
rendered with Testing Library against the [in-memory data layer](data-layer.md),
so they exercise real hook/query wiring without a server. A **80% coverage gate**
plus an out-of-band **per-file floor** (`scripts/check-coverage-floor.mjs`) stops
a near-dead live file from hiding behind the aggregate.

**2. Property tests (`fast-check`).** For logic with a large input space — the
search query parser/matcher, pagination, DTO mapping — generative tests assert
invariants across many random inputs instead of a few examples.

**3. Contract suite** ([`src/data/__contract__/`](../../src/data/__contract__/)).
The same behavioral assertions run against **both** `WebDataLayer` (over a faked
matrix-js-sdk client) and `InMemoryDataLayer`, so the two implementations can't
diverge in observable behavior. Adding a contract method means adding a case here.

**4. DTO parity** ([`src/data/tauri/dto-parity.test.ts`](../../src/data/tauri/)).
Parses the Rust serde DTOs and the TS DTOs and fails on any field mismatch — the
gate that lets the Rust side hand-write serde mirrors safely.

**5. E2E in a real browser (Playwright).** Three projects
([`playwright.config.ts`](../../playwright.config.ts), specs in
[`e2e/`](../../e2e/)):

- **`boot`** — the real built app + `WebDataLayer` (matrix-js-sdk), backend-free.
  Covers boot, the sign-in surface, and client-side guards, deterministically.
- **`flows`** — the seeded `InMemoryDataLayer` (via `VITE_E2E=1`), booted as a
  server admin. Covers post-login flows (room list, open, send) and the manage
  console incl. the admin **mutations** (create/deactivate/reset/destroy). No
  homeserver.
- **`synapse`** — the real `WebDataLayer` against a **live local Synapse**. The
  browser-crypto regression net + the real protocol path: first-login E2EE
  bootstrap, a send verified by polling Synapse itself, an encrypted-room send
  proving the server stores only ciphertext, and a **two-user** round-trip where
  a second browser context decrypts the message. **Self-skips** when no Synapse
  is reachable, so it's safe in CI. Runs serially + retries Synapse 429s. See
  [`e2e/README.md`](../../e2e/README.md).

A load-bearing property: the in-memory e2e seam is guarded by
`import.meta.env.DEV && VITE_E2E === "1"`, so it is **dead-code-eliminated** from
any production build — verified, not assumed. A prod bundle can never ship the
seeded fake.

**6. Live verification (by hand, against a real server).** Not part of `npm
test` — probes that exercise the genuine protocol/SDK behavior:

- [`verification/`](../../verification/) — a throwaway-Synapse compose + runbook,
  and an opt-in automated integration suite (env-gated).
- [`verification/tauri-spike/`](../../verification/tauri-spike/) — small Rust
  binaries that drive `matrix-rust-sdk` directly to confirm native behavior
  (e.g. `space_pl_probe` reproduces + verifies the power-levels-after-create
  race fix).
- [`archival-bot/verification/`](../../archival-bot/verification/) — a live
  end-to-end proof the bot decrypts an E2EE message into the archive.

**7. Native gate (Rust).** `cargo fmt --check`, `clippy -D warnings`, and
`cargo test` for [`src-tauri/`](../../src-tauri/).

## CI

Four workflows in [`.github/workflows/`](../../.github/workflows/):

- **`ci.yml`** — on every push to `main` + every PR. It just calls the reusable
  **`gate.yml`**, so there is one definition of "what must pass" (shared with
  releases, can't drift).
- **`gate.yml`** (`workflow_call`) — the quality gate: prod-dep audit, lint,
  typecheck, format check, `knip` (dead code, blocking), SBOM; the coverage-gated
  test run; the Playwright e2e smoke (the `synapse` project self-skips); and the
  native Rust job (fmt/clippy/build).
- **`security.yml`** — on push/PR **and weekly** (so newly-disclosed advisories
  against unchanged deps surface without a push). **osv-scanner** is **blocking**
  (npm + the Tauri crate, gated by [`osv-scanner.toml`](../../osv-scanner.toml));
  **Trivy** is report-only. Details in [security-scanning.md](../security-scanning.md).
- **`release.yml`** — on a `v*.*.*` tag: re-runs the full gate, then publishes a
  gated GitHub Release bearing a CycloneDX SBOM and build-provenance attestation.

> The weekly security scan is why a pipeline can "fail with no code change" — a
> new CVE against a transitive dep trips the blocking osv-scanner. The fix is a
> lockfile bump, not a code change.

## Local gate discipline

Run the full gate before every commit and **never mask exit codes** — don't pipe
lint/tests through `tail`/`grep` inside `&&` chains (capture `$?` before trimming
output). The scripts are in [`package.json`](../../package.json): `typecheck`,
`lint`, `format:check`, `test` / `test:coverage`, `deadcode`, `e2e`, `sbom`.
