import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    // Allow ephemeral Cloudflare quick-tunnel hosts (https://*.trycloudflare.com)
    // so the dev server can be reached over TLS from phones/other devices —
    // secure context is required for crypto.randomUUID (message sends). Dev-only;
    // production serves the built app, not vite.
    allowedHosts: [".trycloudflare.com"],
    proxy: {
      // The board sync relay, same-origin in every environment: the web layer
      // mints at /jam-sync/ticket and the engine opens ws(s)://host/jam-sync, so
      // dev proxies exactly what deploy/nginx.conf routes in production. `ws` is
      // what upgrades the socket; the rewrite strips the prefix because the
      // relay serves /ticket and /health at its root.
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
      // The git forge (Forgejo), fronted by forge-gateway (never Forgejo
      // directly): the embed loads Forgejo under /forge and the gateway is the
      // one holder of a Forgejo credential. Proxied UNCHANGED (Forgejo's ROOT_URL
      // is /forge/); `ws` upgrades its live sockets. Point FORGE_TIER_URL at the
      // gateway (default :8790). Without it running, /forge 502s — honest: the
      // forge cannot load without the gateway.
      "/forge": {
        target: process.env.FORGE_TIER_URL ?? "http://localhost:8790",
        changeOrigin: true,
        ws: true,
      },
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
