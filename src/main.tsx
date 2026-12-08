import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/global.css";
import { App } from "./App";
import { DataLayerSuspense } from "./data/data-layer-boot";
import { selectDataLayer } from "./data/select-data-layer";
import { isTauri } from "./data/tauri/is-tauri";
import { invoke } from "./data/tauri/tauri-invoke";
import { loadRuntimeConfig } from "./lib/config";
import { ConfigProvider } from "./lib/config-provider";
import { createConsoleSink, createLogger } from "./lib/log";
import { LoggerProvider } from "./lib/log-provider";
import { createQueryClient } from "./lib/query";

/**
 * Anti-flash (native shell): the Tauri window is created hidden (`visible: false`) so the user
 * never sees the blank webview before the first React frame. Reveal it once we've painted —
 * double-rAF puts us past the first committed frame. No-op on the web; best-effort (a Rust-side
 * failsafe shows the window after a grace period regardless, so a failure here can't strand it).
 */
function revealNativeWindow() {
  if (!isTauri()) return;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      void invoke("show_main_window").catch(() => undefined);
    });
  });
}

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Root element #root not found");
}

const logger = createLogger({ sinks: [createConsoleSink()] });
const queryClient = createQueryClient();

// Module-scoped promise: started immediately at boot, then consumed by
// React 19's use() inside DataLayerBoot. Construction outside the React
// tree means the promise reference is stable across re-renders. The
// matrix-js-sdk code is in the chunk this import lands in. Independent of the
// config fetch, so it runs in parallel — the two settle concurrently.
const dataLayerPromise = selectDataLayer({ queryClient, logger });

// Resolve the deployment config (fetches /config.json, times out, falls back to
// compiled defaults in dev / fails closed in prod) before mounting, so
// ConfigProvider has the effective config from the first render — the homeserver
// URL/branding/flags must be right before the login screen paints.
loadRuntimeConfig()
  .then((config) => {
    createRoot(rootEl).render(
      <StrictMode>
        <ConfigProvider config={config}>
          <LoggerProvider logger={logger}>
            <QueryClientProvider client={queryClient}>
              <DataLayerSuspense promise={dataLayerPromise} logger={logger}>
                <App />
              </DataLayerSuspense>
            </QueryClientProvider>
          </LoggerProvider>
        </ConfigProvider>
      </StrictMode>,
    );
    revealNativeWindow();
  })
  .catch((err: unknown) => {
    // Prod fail-closed (a missing/invalid config.json): show an honest, static
    // message rather than a blank screen or booting with insecure defaults.
    logger.error(
      { event: "config.load_failed", module: "main" },
      err instanceof Error ? err.message : String(err),
    );
    rootEl.textContent =
      "This application could not load its configuration and cannot start. Please contact your administrator.";
    revealNativeWindow(); // the error message must be visible on native too
  });
