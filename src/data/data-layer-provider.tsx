import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { DataLayerContext } from "./data-layer-context";

export interface DataLayerProviderProps {
  dataLayer: MatrixDataLayer;
  children: ReactNode;
}

/**
 * Mount this near the root of the React tree, above any component or hook
 * that needs to talk to the data layer.
 *
 * Kept in its own file so `react-refresh/only-export-components` is satisfied
 * (the rule wants components separated from hooks/constants for hot-reload
 * safety).
 */
export function DataLayerProvider({ dataLayer, children }: DataLayerProviderProps) {
  return <DataLayerContext.Provider value={dataLayer}>{children}</DataLayerContext.Provider>;
}
