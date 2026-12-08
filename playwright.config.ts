import { existsSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

/**
 * E2E coverage (audit 2026-07-02: the biggest test-pyramid gap). Two flavors, each
 * against its own dev server:
 *
 *  - `boot` (real WebDataLayer, :5173) — the real app + matrix-js-sdk boots to a
 *    usable sign-in surface; backend-free, so deterministic + offline.
 *  - `flows` (seeded InMemory, :5174 via VITE_E2E=1) — post-login flows (room list,
 *    open room, send) against a seeded in-memory data layer, no homeserver.
 *
 * The InMemory seam is a compile-time-`false` branch in production (see
 * selectDataLayer) — zero prod impact. Real login → rooms against a homeserver,
 * and the SSO popup, still need a seeded Synapse / OIDC IdP (see e2e/README.md).
 */
// Bind/connect via 127.0.0.1 (IPv4), not `localhost` — `localhost` can resolve to
// ::1 (IPv6), whose bind fails (EPERM) in some sandboxed environments, and IPv4 is
// more deterministic for a test server. The dev-server commands pass a matching
// `--host 127.0.0.1`.
// vite.config.ts serves HTTPS whenever a locally-trusted cert is present, so this
// must agree with it. It did not: with dev-certs/ in place the dev server is https
// and `reuseExistingServer` could never match an http URL, so Playwright tried to
// start a SECOND server and died on "Port 5173 is already in use". The suite was
// unrunnable for anyone who had done the one-time `npm run dev:certs` setup.
const HAS_CERTS = existsSync("dev-certs/cert.pem") && existsSync("dev-certs/key.pem");
const SCHEME = HAS_CERTS ? "https" : "http";
// The cert is issued for the localtest.me names, not 127.0.0.1 — and the workspace
// tier NEEDS them: CryptPad is framed from a same-site sibling origin, which a
// bare-IP host can never be.
const REAL_HOST = HAS_CERTS ? "app.localtest.me" : "127.0.0.1";
const REAL_URL = `${SCHEME}://${REAL_HOST}:5173`;
const E2E_URL = `${SCHEME}://${REAL_HOST}:5174`;
const isCI = !!process.env.CI;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 2 : 0,
  reporter: isCI ? "github" : "list",
  use: {
    trace: "on-first-retry",
    // mkcert's CA is trusted by the OS but not by Playwright's bundled Chromium.
    ignoreHTTPSErrors: HAS_CERTS,
  },
  projects: [
    {
      name: "boot",
      testMatch: /sign-in\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], baseURL: REAL_URL },
    },
    {
      name: "flows",
      testMatch: /(flows|admin|timeline|org-sidebar)\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], baseURL: E2E_URL },
    },
    {
      // Real WebDataLayer against a LIVE local Synapse (verification/'s compose) —
      // the browser-crypto regression net. Self-skips when no Synapse is reachable
      // (CI), so it's safe in the default `npm run e2e`. SERIAL (fullyParallel off):
      // real crypto + fresh registrations per test would otherwise burst Synapse's
      // registration rate limit (429), and two-context tests want a quiet server.
      name: "synapse",
      testMatch: /(e2ee|jam-boards)\.spec\.ts/,
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"], baseURL: REAL_URL },
    },
    {
      // SSO against a live Synapse AND a live Keycloak. Serial and slow by nature:
      // a real popup, a real IdP form, a real token exchange. Self-skips when
      // either service is missing, so the default run stays green without them.
      name: "sso",
      testMatch: /sso\.spec\.ts/,
      fullyParallel: false,
      use: { ...devices["Desktop Chrome"], baseURL: REAL_URL },
    },
  ],
  webServer: [
    {
      command: `npm run dev:web -- --host ${HAS_CERTS ? "0.0.0.0" : "127.0.0.1"}`,
      url: REAL_URL,
      reuseExistingServer: !isCI,
      timeout: 120_000,
      // Separate from `use.ignoreHTTPSErrors`, which only covers the BROWSER.
      // The webServer readiness probe is its own fetch and rejects the mkcert CA
      // without this — the failure looks like a server that never started.
      ignoreHTTPSErrors: HAS_CERTS,
    },
    {
      command: "npm run dev:e2e",
      url: E2E_URL,
      reuseExistingServer: !isCI,
      timeout: 120_000,
      ignoreHTTPSErrors: HAS_CERTS,
    },
  ],
});
