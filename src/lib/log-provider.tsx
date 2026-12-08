import type { ReactNode } from "react";
import type { Logger } from "./log";
import { LoggerContext } from "./log-context";

export interface LoggerProviderProps {
  logger: Logger;
  children: ReactNode;
}

/**
 * Mount this near the root of the React tree, above any component or hook
 * that needs to log. Kept in its own file so
 * `react-refresh/only-export-components` is satisfied.
 */
export function LoggerProvider({ logger, children }: LoggerProviderProps) {
  return <LoggerContext.Provider value={logger}>{children}</LoggerContext.Provider>;
}
