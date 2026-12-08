import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Origin isolation serves the forge from its own SAME-SITE host over HTTPS, and
// the app must match: http://app.localtest.me is NOT a secure context (crypto /
// E2EE break), only https is. If a locally-trusted cert is present the dev server
// runs HTTPS; otherwise it stays HTTP (so the app still boots before the one-time
// `mkcert` setup — see forge-gateway/README.md / dev-up.sh).
const DEV_CERT = "dev-certs/cert.pem";
const DEV_KEY = "dev-certs/key.pem";
const devHttps =
  existsSync(DEV_CERT) && existsSync(DEV_KEY)
    ? { key: readFileSync(DEV_KEY), cert: readFileSync(DEV_CERT) }
    : undefined;

// The workspace-host page is FRAMED by the app (same-origin in this build), so it must
// permit same-origin framing — the app's blanket `X-Frame-Options: DENY` (clickjacking
// protection for the top-level app) would otherwise block the WorkspaceSurface iframe.
// Set framing PER PATH: DENY everywhere, SAMEORIGIN for /workspace-host.html. Production
// does the same in deploy/nginx.conf; a cross-origin host deploy would instead use
// `Content-Security-Policy: frame-ancestors <app-origin>` on the host's own server.
const workspaceHostFrameHeaders: Plugin = {
  name: "workspace-host-frame-headers",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = (req.url ?? "").split("?")[0];
      res.setHeader("X-Frame-Options", path === "/workspace-host.html" ? "SAMEORIGIN" : "DENY");
      next();
    });
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), workspaceHostFrameHeaders],
  server: {
    port: 5173,
    strictPort: true,
    ...(devHttps ? { https: devHttps } : {}),
    // Allow ephemeral Cloudflare quick-tunnel hosts (https://*.trycloudflare.com)
    // so the dev server can be reached over TLS from phones/other devices —
    // secure context is required for crypto.randomUUID (message sends). Dev-only;
    // production serves the built app, not vite. `.localtest.me` lets the app be
    // reached at http://app.localtest.me:5173 — a SAME-SITE sibling of the forge
    // origin (forge.localtest.me:8790), which the origin-isolation dev topology
    // needs so the forge ticket cookie flows to the cross-origin iframe.
    allowedHosts: [".trycloudflare.com", ".localtest.me"],
    // Conservative security headers on the dev server so it behaves like the production
    // tier (deploy/nginx.conf). X-Frame-Options is set PER PATH by the
    // `workspace-host-frame-headers` plugin above (DENY for the app, SAMEORIGIN for the
    // workspace-host page the app frames), not here — a blanket DENY would block that
    // same-origin embed. The app is otherwise the top-level document: it FRAMES the
    // cross-origin forge/design iframes, whose embeddability their OWN origins decide.
    // Deliberately NO Content-Security-Policy / frame-ancestors here: a dev CSP would have
    // to enumerate the HMR client and the cross-origin embeds; the production CSP lives in
    // deploy/nginx.conf.
    headers: {
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
    proxy: {
      // The board sync relay, same-origin in every environment: the web layer
      // mints at /jam-sync/ticket and the engine opens ws(s)://host/jam-sync, so
      // dev proxies exactly what deploy/nginx.conf routes in production. `ws` is
      // what upgrades the socket; the rewrite strips the prefix because the
      // relay serves /ticket and /health at its root.
      // The workspace custody gateway, same-origin in every environment: the web
      // layer mints at /workspace/_gateway/session and reads documents under
      // /workspace/docs, so dev proxies exactly what deploy/nginx.conf routes in
      // production. NOT rewritten — the gateway serves the /workspace prefix
      // itself, so what nginx forwards and what dev forwards are identical.
      //
      // Anchored with a TRAILING SLASH, and that is load-bearing: a bare
      // "/workspace" prefix also matches `/workspace-host.html`, the app's OWN
      // page that frames the editor. It would be forwarded to the gateway and
      // 401 there, breaking the editor entirely while every API call still
      // worked. deploy/nginx.conf must draw the same boundary.
      "^/workspace/": {
        target: process.env.WORKSPACE_GATEWAY_URL ?? "http://localhost:8792",
        changeOrigin: true,
      },
      "/jam-sync": {
        target: "http://localhost:8787",
        changeOrigin: true,
        ws: true,
        rewrite: (path) => path.replace(/^\/jam-sync/, ""),
      },
      // The design tier, same-origin in every environment: the embed bundle,
      // ticket mint, RPC, websocket and media all live under /design-assets, and
      // deploy/nginx.conf routes them (static -> penpot-assets, backend -> the
      // gateway). Dev proxies the WHOLE prefix, UNCHANGED (nginx expects it), to
      // the running design tier. `ws` upgrades the notification socket. Point
      // DESIGN_TIER_URL at wherever the tier is stood up (default: the compose
      // deployment on :8080). Without the tier running, /design-assets 502s —
      // which is honest: the editor cannot load without it.
      "/design-assets": {
        target: process.env.DESIGN_TIER_URL ?? "http://localhost:8080",
        changeOrigin: true,
        ws: true,
      },
      // NB: the git forge is NO LONGER proxied here. Origin isolation serves it
      // from its OWN origin (forge.localtest.me:8790 in dev) so a Forgejo XSS is
      // contained by the same-origin policy — the app talks to it cross-origin
      // (mint + iframe), never through a same-origin /forge path. See
      // forge-gateway/README.md and src/lib/config.ts (forgeOrigin).
    },
  },
  // The Rust crypto (E2EE) WASM must NOT go through esbuild dep pre-bundling: that
  // rewrites its `new URL('…_bg.wasm', import.meta.url)` to the `.vite/deps` copy and
  // breaks `initRustCrypto()` at runtime (crypto silently unavailable — the encryption
  // UI reads "not available"). Excluding it lets Vite serve the package from source and
  // resolve the .wasm asset natively. Verified in a real browser against dev Synapse.
  // Workspace packages are TypeScript source behind a node_modules symlink, not
  // published dist output. Excluding them from esbuild dep pre-bundling lets Vite
  // serve them from source (and keeps HMR working when editing a package).
  optimizeDeps: {
    exclude: [
      "@matrix-org/matrix-sdk-crypto-wasm",
      "@chat/contracts",
      "@chat/board-matrix",
      "@chat/engine-jam",
      "@board-kit/boards",
    ],
  },
  build: {
    target: "es2022",
    rollupOptions: {
      // Two HTML entries: the app, and the standalone workspace-host page that runs
      // CryptPad's Integration API in isolation and bridges it to the app over
      // postMessage (src/workspace-host/main.ts). In production the host is served from
      // its OWN origin for isolation; in this build it ships alongside the app and the
      // app frames it at /workspace-host.html.
      input: {
        index: fileURLToPath(new URL("./index.html", import.meta.url)),
        "workspace-host": fileURLToPath(new URL("./workspace-host.html", import.meta.url)),
      },
    },
    // Emitted so `npm run verify:bundle` can walk the graph the bundler actually
    // recorded, rather than parsing built JavaScript and guessing at its imports.
    manifest: true,
    // "hidden": emit source maps (kept in the release tarball for debugging /
    // error-tracking) but DON'T reference them from the JS, so browsers never
    // auto-fetch them. Combined with nginx 404ing *.map (deploy/nginx.conf), the
    // annotated source is never served publicly — IL-4/CUI: no source disclosure.
    sourcemap: "hidden",
    // matrix-js-sdk lands in its own dynamically-imported chunk (~940 kB
    // minified, via selectDataLayer's import()). It loads in parallel and isn't
    // on the first-paint path, so the default 500 kB warning is noise for it.
    // Tuned just above that chunk so the build still flags anything that
    // unexpectedly balloons past ~1 MB (including the SDK growing materially).
    chunkSizeWarningLimit: 1000,
  },
  test: {
    globals: true,
    environment: "jsdom",
    // jsdom has no layout, so the real @tanstack/react-virtual measures a 0-height
    // container and renders zero rows — which would blank every timeline test. Swap
    // in a render-all double for the unit/contract suite; true windowing is verified
    // by Playwright in a real browser (e2e/). The app build is unaffected — this
    // alias is scoped to the test runner only.
    alias: {
      "@tanstack/react-virtual": fileURLToPath(
        new URL("./src/test-utils/react-virtual-mock.ts", import.meta.url),
      ),
      // The real WebGL/modern-CSS shader lib can't run in jsdom — swap it for a
      // no-op mount so LoginBackdrop stops spewing getContext / CSS-parse errors.
      "@paper-design/shaders": fileURLToPath(
        new URL("./src/test-utils/paper-shaders-mock.ts", import.meta.url),
      ),
    },
    setupFiles: ["./src/test-setup.ts"],
    css: false,
    // Vitest owns the unit/contract suite (src + packages, *.test.ts).
    // Playwright E2E specs live in e2e/ as *.spec.ts and must NOT be collected
    // here — they import @playwright/test and run in a real browser (`npm run e2e`).
    include: ["src/**/*.test.{ts,tsx}", "packages/**/*.test.{ts,tsx}"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "json"],
      include: ["src/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
      exclude: [
        "**/*.test.{ts,tsx}",
        // Ambient declaration files have no runtime — they're erased by tsc.
        "**/*.d.ts",
        "src/test-setup.ts",
        "src/main.tsx",
        // The workspace-host page's browser entry — a runtime-only DOM shell (reads query
        // params, injects the cryptpad-api.js script, wires real browser deps into
        // createWorkspaceHost). Its logic lives in host.ts, which is unit-tested. Excluded
        // like src/main.tsx, the analogous SPA entry.
        "src/workspace-host/main.ts",
        // Test seam — exercised by contract tests via behavior assertions,
        // not by direct coverage of mock internals.
        "src/test-utils/**",
        // Contract test infrastructure (reusable assertion blocks + the
        // reaction-scoped fake matrix-js-sdk client) — test code, not product.
        "src/data/__contract__/**",
        // E2E-only seed/data-layer, exercised by Playwright (npm run e2e), not
        // vitest; dead-code-eliminated from production builds.
        "src/data/e2e/**",
        // Pure type declarations — erased at runtime, nothing to cover.
        // NB: only these files are types-only. packages/contracts/src/search/**
        // carries real runtime code (fuzzy, matcher, query-parser) and IS covered,
        // so the package must not be excluded wholesale.
        "packages/contracts/src/dtos/**",
        "packages/contracts/src/data-layer.ts",
        "packages/contracts/src/events.ts",
        "packages/contracts/src/audit.ts",
        // Admin API request/response TYPES only (no runtime code) — same as above.
        "src/data/web/admin-helpers.ts",
        // engine-jam Excalidraw mount glue — exercised by Playwright (npm run
        // e2e), not vitest; mounting Excalidraw in jsdom isn't meaningful, so
        // these are e2e-covered UI glue, not unit-covered.
        "packages/engine-jam/src/mount.tsx",
        "packages/engine-jam/src/MobileToolbar.tsx",
        "packages/engine-jam/src/icons.tsx",
      ],
      thresholds: {
        lines: 80,
        branches: 80,
        functions: 80,
        statements: 80,
        // NB (audit-3 A9): a low PER-FILE floor to stop a ~0%-covered live file
        // hiding behind the aggregate is NOT expressible in vitest thresholds —
        // glob thresholds are aggregate-over-matching-files (verified: a 45% glob
        // floor didn't fail a 38%-covered file), and `perFile: true` would demand
        // the full 80% of every file. So it's enforced OUT OF BAND: the `json`
        // reporter (above) emits coverage-final.json, and `test:coverage` chains
        // scripts/check-coverage-floor.mjs, which fails if any covered file drops
        // below a 40% per-file statement floor. Catches a near-dead live file
        // without demanding 80% everywhere.
      },
    },
  },
});
