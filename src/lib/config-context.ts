import { createContext, useContext } from "react";
import type { RuntimeConfig } from "./config";

/**
 * React Context that carries the active `RuntimeConfig`.
 *
 * Default `null` so any consumer used outside of a `ConfigProvider` raises
 * a clear error rather than silently misbehaving. The Context is exported so
 * `ConfigProvider` (in its own file, kept separate per the react-refresh
 * rule that wants components and non-components in different files) can
 * supply it.
 */
export const ConfigContext = createContext<RuntimeConfig | null>(null);

/**
 * Hook for components and other hooks to read the active runtime config.
 *
 * Throws if no `ConfigProvider` is mounted above the consumer. Raising at
 * the consumption point keeps the error location obvious instead of pushing
 * the failure into unrelated parts of the UI.
 */
export function useRuntimeConfig(): RuntimeConfig {
  const value = useContext(ConfigContext);
  if (value === null) {
    throw new Error(
      "useRuntimeConfig called outside of a <ConfigProvider>. Mount one near the root.",
    );
  }
  return value;
}
