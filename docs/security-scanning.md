# Security scanning & compliance readiness

Shift-left for the security review the receiving team will run at handoff (SonarQube, Trivy,
CVE scans) and the NIAP / Common Criteria evaluation an IL-4/DoD deployment ultimately needs.
The goal is a **clean, documented** starting point, not a green checkmark that hides work.

## What runs today

| Layer                            | Tool                                                                  | Where                      | Blocking?                                  |
| -------------------------------- | --------------------------------------------------------------------- | -------------------------- | ------------------------------------------ |
| JS dependency CVEs               | `npm audit --omit=dev --audit-level=high`                             | `gate.yml`                 | yes (0 findings)                           |
| SBOM                             | CycloneDX (release)                                                   | `gate.yml` / `release.yml` | n/a                                        |
| **Dep CVEs (npm + Tauri crate)** | **osv-scanner**                                                       | `security.yml`             | **yes**, gated by `osv-scanner.toml`       |
| **Deps + IaC + secrets**         | **Trivy** (fs: `deploy/Dockerfile`, `nginx.conf`, lockfiles, secrets) | `security.yml`             | **report-only** → table in the Actions log |
| Lint / types                     | ESLint (strict) + `tsc` + clippy `-D warnings`                        | `gate.yml`                 | yes                                        |

Run the dep scan locally exactly as CI does:

```sh
osv-scanner scan source --config=osv-scanner.toml \
  --lockfile=package-lock.json \
  --lockfile=src-tauri/Cargo.lock
```

## Current CVE state (2026-07-05)

- **JS: clean** (0 high+).
- **Rust: 0 Critical, 0 High.** Every finding is **transitive** (Tauri / matrix-sdk trees);
  the live scan filters 20, each triaged in [`osv-scanner.toml`](../osv-scanner.toml) with a
  justification:
  - **Tauri 2 Linux GTK backend** (`gtk`/`gdk`/`atk`/`glib`…) — `webkit2gtk` deps, **not
    compiled for macOS/Windows/mobile**, unmaintained gtk-rs `0.18`. Includes the only scored
    one, **glib RUSTSEC-2024-0429 (Medium 6.9)** — unsoundness fixed in `glib 0.20`, gated on
    Tauri bumping gtk-rs. Not reachable from app code (the webview is the OS browser engine).
  - **Build-time proc-macros** (`derivative`, `proc-macro-error*`) — compile-time only, not in
    the shipped binary.
  - **Unmaintained `unic-*`** unicode crates — no known exploit, no successor version in-tree.

**Policy:** osv-scanner is BLOCKING, so a _new_, un-triaged advisory fails CI — the exception
list can only shrink (a Tauri/matrix-sdk bump drops the crate) or be consciously extended with
a reason. Re-run and prune on every dependency bump.

## SonarQube

Needs a server (SonarCloud — free for the eventual org — or self-hosted), so it wires at
handoff, not now. Prep: add `sonar-project.properties` (sources `src/`, `shared-types/`,
`src-tauri/src/`; coverage `coverage/lcov.info` from `npm run test:coverage`) and a
`SONAR_TOKEN` secret. Much of Sonar's _code-smell_ surface is already covered by the strict
ESLint + clippy gate; Sonar adds cross-file security hotspots + the coverage dashboard.

## SAST / CodeQL — deliberately not wired here

CodeQL (and anything posting SARIF to the code-scanning "Security tab") is **omitted on
purpose**: this repo is private, and code scanning on a private repo requires **GitHub Advanced
Security**, which isn't in play. Rather than run a job that can only error, `security.yml`
sticks to what works with no premium features — osv-scanner (blocking dep CVEs) + Trivy
(report-only, table in the Actions log).

If this ever lands in an org that _has_ GHAS (e.g. at handoff) or the repo goes public: enable
Code scanning in repo settings, add a CodeQL job (`github/codeql-action` init/analyze,
`languages: javascript-typescript`, `queries: security-extended`, `security-events: write`),
and optionally switch Trivy to SARIF upload for the richer Security-tab view. SonarQube (above)
covers much of the same SAST ground and needs only a server, not GHAS.

## NIAP / Common Criteria — App Software PP readiness

NIAP isn't a scan; it's a lab evaluation against a **Protection Profile**. For a
browser-delivered app the closest fit is the **Protection Profile for Application Software**
(App PP). Mapping our existing posture to its SFRs (so an evaluator sees intent, not a
scramble):

| App PP requirement                            | How we meet it                                                                                                                                                                                | Reference                                                                                             |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **FCS_STO_EXT.1** — storage of secrets        | IL-4: **no plaintext secrets to disk** in the browser; session/token memory-only, reload re-auths. Native crypto store is FDE + OS-keychain passphrase.                                       | `il4-no-at-rest-persistence`, `docs/crypto-recovery-and-archival-decision.md`, `crypto-store-at-rest` |
| **FCS_TLSC_EXT.1** — TLS as client            | Homeserver **must be https** (http only on loopback for dev), enforced in the data layer + CSP `connect-src`; no downgrade.                                                                   | `isValidHomeserverUrl`, `deploy/nginx.conf`, `docs/go-live.md` §2                                     |
| **FCS_COP / FCS_CKM** — crypto                | **No custom crypto.** E2EE via matrix-rust-sdk / vodozemac (audited); WebCrypto + OS primitives otherwise.                                                                                    | `e2ee-decision`                                                                                       |
| **FCS_RBG_EXT** — random                      | OS RNG (`getrandom` native; WebCrypto in browser).                                                                                                                                            | `src-tauri/src/crypto.rs`                                                                             |
| **FDP_DEC / FDP_DAR** — data at rest / access | IL-4 no-at-rest; authenticated media fetched `cache:"no-store"` so it never lands on disk.                                                                                                    | `il4-no-at-rest-persistence`                                                                          |
| **FTP_DIT_EXT.1** — data in transit           | All homeserver traffic over TLS; no cleartext.                                                                                                                                                | as FCS_TLSC                                                                                           |
| **FMT_MEC / FMT_SMF** — configuration         | Runtime `/config.json` (no secrets baked in); homeserver/branding/features are deployment config.                                                                                             | `src/lib/config.ts`, `deploy/config.example.json`                                                     |
| **FPT_AEX_EXT.1** — anti-exploitation         | Strict CSP (no `unsafe-eval` beyond the wasm requirement), no `eval`, hardened nginx headers, source maps 404'd (no source disclosure), Tauri capabilities scoped to core (no fs/shell/http). | `vite.config.ts`, `deploy/nginx.conf`, `src-tauri/capabilities/`                                      |
| **FPT_TUD_EXT.1** — trusted update            | Signed, SBOM-bearing GitHub Releases; SemVer gate.                                                                                                                                            | `release.yml`                                                                                         |
| **Audit** (accountability)                    | Authoritative audit is server-side (Synapse → SIEM, WORM); in-session recorder is a non-authoritative view.                                                                                   | `docs/audit-trail-architecture.md`                                                                    |

**Known gap for a full eval:** the one Medium (glib, Linux-only/transitive) should clear on a
Tauri gtk-rs bump; a formal PP self-assessment (Assurance Activities per the App PP) is a
handoff deliverable, not code.

## Handoff checklist

- [ ] Stand up SonarQube (SonarCloud or self-host) + `SONAR_TOKEN`; add `sonar-project.properties`.
- [ ] Baseline Trivy's IaC/secret findings, then flip its `exit-code` to `1` (blocking).
- [ ] Re-run osv-scanner after any Tauri/matrix-sdk bump; prune `osv-scanner.toml`.
- [ ] Bump Tauri when a release ships gtk-rs ≥ 0.20 (clears glib RUSTSEC-2024-0429).
- [ ] Formal App-PP self-assessment (Assurance Activities) for the NIAP evaluator.
