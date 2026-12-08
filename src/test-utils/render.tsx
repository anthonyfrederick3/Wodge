import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderOptions, type RenderResult } from "@testing-library/react";
import { type ReactElement, type ReactNode, useEffect } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { DataLayerProvider } from "../data/data-layer-provider";
import { InMemoryDataLayer } from "../data/in-memory-data-layer";
import { DEFAULT_CONFIG, type RuntimeConfig } from "../lib/config";
import { ConfigProvider } from "../lib/config-provider";
import { createCaptureSink, createLogger, type LogEntry, type Logger } from "../lib/log";
import { LoggerProvider } from "../lib/log-provider";
import { createQueryClient, installDataLayerEventHandlers } from "../lib/query";

export interface RenderWithProvidersOptions extends Omit<RenderOptions, "wrapper"> {
  /** A pre-built data layer. If omitted, a fresh `InMemoryDataLayer` is created. */
  dataLayer?: MatrixDataLayer;
  /** Override the runtime config. If omitted, `DEFAULT_CONFIG` is used. */
  config?: RuntimeConfig;
  /**
   * Skip mounting `installDataLayerEventHandlers`. Default `false` so the
   * test harness mirrors the production boot in `src/main.tsx`. Pass `true`
   * when a test needs to assert directly on event-router wiring without
   * the default subscriptions running underneath.
   */
  skipEventHandlers?: boolean;
}

export interface RenderWithProvidersResult extends RenderResult {
  dataLayer: MatrixDataLayer;
  queryClient: QueryClient;
  logger: Logger;
  /** Array of structured log entries captured during the test. */
  logEntries: LogEntry[];
}

/**
 * Render a component wrapped in the providers a real app mounts at the root:
 *
 *   1. A fresh `QueryClientProvider` per test so caches do not leak.
 *   2. A `DataLayerProvider` carrying either an injected layer or a fresh
 *      `InMemoryDataLayer`.
 *   3. `installDataLayerEventHandlers(dataLayer, queryClient)` mounted via
 *      `useEffect` so React's unmount lifecycle (which React Testing Library
 *      invokes during `cleanup()` between tests) detaches every subscription.
 *      This matters when tests reuse a long-lived injected data layer across
 *      multiple `renderWithProviders` calls; without the cleanup, handlers
 *      would accumulate and earlier subscribers would still receive events
 *      from later tests.
 *
 * Returns the standard `RenderResult` plus `dataLayer` and `queryClient` so
 * tests can drive state (via `(dataLayer as InMemoryDataLayer).seed(...)`)
 * and inspect cache (via `queryClient.getQueryData(...)`). Production code
 * never reaches for the concrete InMemoryDataLayer type.
 */
export function renderWithProviders(
  ui: ReactElement,
  {
    dataLayer,
    config = DEFAULT_CONFIG,
    skipEventHandlers = false,
    ...rest
  }: RenderWithProvidersOptions = {},
): RenderWithProvidersResult {
  const resolvedDataLayer = dataLayer ?? new InMemoryDataLayer();
  const queryClient = createQueryClient();
  // Capture sink so tests can assert on emitted log lines.
  const captureSink = createCaptureSink();
  const logger = createLogger({ sinks: [captureSink] });

  function Providers({ children }: { children: ReactNode }) {
    useEffect(() => {
      if (skipEventHandlers) return undefined;
      return installDataLayerEventHandlers(resolvedDataLayer, queryClient, logger);
    }, []);

    return (
      <ConfigProvider config={config}>
        <LoggerProvider logger={logger}>
          <QueryClientProvider client={queryClient}>
            <DataLayerProvider dataLayer={resolvedDataLayer}>{children}</DataLayerProvider>
          </QueryClientProvider>
        </LoggerProvider>
      </ConfigProvider>
    );
  }

  return {
    ...render(ui, { wrapper: Providers, ...rest }),
    dataLayer: resolvedDataLayer,
    queryClient,
    logger,
    logEntries: captureSink.entries,
  };
}
