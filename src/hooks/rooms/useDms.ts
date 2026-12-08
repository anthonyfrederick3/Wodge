import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS } from "../../lib/query";
import { useLocalList } from "./useLocalList";

/**
 * Read the user's direct messages — a single-pass local read via the dedicated
 * `listDms` (DM detection lives in the layer: `m.direct` on Web). The cache key
 * sits under the shared `["rooms"]` prefix so the central router's room-update
 * invalidations refresh it alongside the main room list.
 */
export function useDms() {
  const dataLayer = useDataLayer();
  return useLocalList([...QUERY_KEYS.rooms, "dms"], () => dataLayer.listDms());
}
