import { createContext, useContext } from "react";
import type { Logger } from "./log";

/**
 * React Context that carries the active `Logger`.
 *
 * Default `null` so any consumer used outside of a `LoggerProvider` raises
 * a clear error rather than silently swallowing log lines (or worse,
 * silently importing a different logger and losing observability).
 */
export const LoggerContext = createContext<Logger | null>(null);

/**
 * Hook for components and other hooks to read the active logger.
 *
 * Throws if no `LoggerProvider` is mounted above the consumer. Raising at
 * the consumption point keeps the error location obvious — silent loss of
 * log lines is the worst-case failure for observability code.
 */
export function useLogger(): Logger {
  const value = useContext(LoggerContext);
  if (value === null) {
    throw new Error("useLogger called outside of a <LoggerProvider>. Mount one near the root.");
  }
  return value;
}
