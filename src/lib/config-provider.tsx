import type { ReactNode } from "react";
import type { RuntimeConfig } from "./config";
import { ConfigContext } from "./config-context";

export interface ConfigProviderProps {
  config: RuntimeConfig;
  children: ReactNode;
}

/**
 * Mount this near the root of the React tree, above any component or hook
 * that needs runtime configuration. Kept in its own file so
 * `react-refresh/only-export-components` is satisfied.
 */
export function ConfigProvider({ config, children }: ConfigProviderProps) {
  return <ConfigContext.Provider value={config}>{children}</ConfigContext.Provider>;
}
