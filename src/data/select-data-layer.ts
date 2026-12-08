import type { QueryClient } from "@tanstack/react-query";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { type Logger } from "../lib/log";
import { installDataLayerEventHandlers } from "../lib/query";
import { openSsoUiaPopup } from "../lib/sso-uia-popup";
import { isTauri } from "./tauri/is-tauri";

export interface SelectDataLayerDeps {
  queryClient: QueryClient;
  logger: Logger;
}

/**
 * Construct the active `MatrixDataLayer` for the current runtime.
 *
 * The import of `WebDataLayer` is **dynamic** so `matrix-js-sdk` and its
 * dependencies live in a separate JS chunk, not in the initial app bundle.
 * The boot in `main.tsx` mounts the React tree immediately and suspends on
 * the resolved data layer; users see the loading shell while the chunk
 * loads, and the rest of the app (LoginForm etc.) hydrates only after.
 *
 * Side effect: installs the central data-layer event handlers
 * (`session.state` → query invalidation, etc.) before returning, so the
 * caller doesn't have to remember to wire them up.
 *
 * Runtime branch: under the Tauri native shell it dynamic-imports
 * `TauriDataLayer` (matrix-rust-sdk via IPC); a plain browser gets `WebDataLayer`.
 * The imports are dynamic so web users never pull the Rust-bridge / `@tauri-apps`
 * code and native users never pull matrix-js-sdk.
 */
export async function selectDataLayer(deps: SelectDataLayerDeps): Promise<MatrixDataLayer> {
  // E2E only: a seeded in-memory data layer for Playwright post-login flow specs.
  // Guarded by BOTH `import.meta.env.DEV` and the opt-in `VITE_E2E` flag. `DEV` is
  // a compile-time `false` in ANY production build (`vite build`) — even if
  // VITE_E2E=1 is set in the environment — so this branch, its dynamic import, and
  // InMemoryDataLayer are dead-code eliminated from prod: a prod build can NEVER
  // ship the seeded fake layer. (VITE_E2E alone is not enough — a production build
  // with VITE_E2E=1 would keep it.) Active only under the E2E dev server
  // (`npm run dev:e2e`, which runs `vite` → DEV=true). See src/data/e2e/.
  if (import.meta.env.DEV && import.meta.env.VITE_E2E === "1") {
    const { createE2EDataLayer } = await import("./e2e/e2e-data-layer");
    const e2eLayer = createE2EDataLayer();
    installDataLayerEventHandlers(e2eLayer, deps.queryClient, deps.logger);
    return e2eLayer;
  }
  // Native shell → the native (matrix-rust-sdk) data layer. It's at functional parity with the web
  // now (2026-07-06): every query the signed-in shell mounts (encryption state, DMs, spaces,
  // invites, admin) is wired, and the handful of still-unsupported methods (push, resend/cancel,
  // resetEncryption) are ALSO stubbed/refused on the web — so the UI behaves identically. So a Tauri
  // shell defaults to it. `VITE_TAURI_DL=1` also forces it in a plain browser (exercising the IPC
  // bridge from dev tooling). The import is dynamic → a SEPARATE lazy chunk (the @tauri-apps/Rust
  // bridge code); a plain browser never loads it at runtime (isTauri() is false), it's only fetched
  // inside the native shell. NB: because isTauri() is a runtime check, the chunk is emitted by every
  // `vite build` — the same dist serves both the web deploy and the embedded Tauri frontend.
  if (isTauri() || import.meta.env.VITE_TAURI_DL === "1") {
    const { TauriDataLayer } = await import("./tauri/TauriDataLayer");
    const tauriLayer = new TauriDataLayer();
    installDataLayerEventHandlers(tauriLayer, deps.queryClient, deps.logger);
    return tauriLayer;
  }
  const { WebDataLayer } = await import("./web/WebDataLayer");
  // Wire the SSO UIA popup driver (M6): lets SSO accounts satisfy the
  // re-auth challenge for device sign-out + encryption reset. Without it, those
  // ops throw "not available" for SSO sessions.
  const dataLayer = new WebDataLayer({
    logger: deps.logger,
    ssoUiaHandler: openSsoUiaPopup,
  });
  installDataLayerEventHandlers(dataLayer, deps.queryClient, deps.logger);
  return dataLayer;
}
