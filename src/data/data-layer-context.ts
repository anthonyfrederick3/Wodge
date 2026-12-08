import { createContext, useContext } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/**
 * React Context that carries the active `MatrixDataLayer` implementation.
 *
 * UI code reaches the data layer through `useDataLayer`. The default is `null`
 * so that any consumer used outside of a `DataLayerProvider` raises a clear
 * error rather than silently misbehaving.
 *
 * The Context is exported so `DataLayerProvider` (in its own file, kept
 * separate per the react-refresh hot-reload rule that wants components and
 * non-components in different files) can supply it.
 */
export const DataLayerContext = createContext<MatrixDataLayer | null>(null);

/**
 * Hook for components and other hooks to read the active data layer.
 *
 * Throws if no `DataLayerProvider` is mounted above the consumer. Raising at
 * the consumption point keeps the error location obvious instead of pushing
 * the failure into unrelated parts of the UI.
 */
export function useDataLayer(): MatrixDataLayer {
  const value = useContext(DataLayerContext);
  if (value === null) {
    throw new Error(
      "useDataLayer called outside of a <DataLayerProvider>. Mount one near the root.",
    );
  }
  return value;
}
