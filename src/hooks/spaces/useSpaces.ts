import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS } from "../../lib/query";
import { useLocalList } from "../rooms/useLocalList";

/**
 * Read the user's spaces (`listSpaces`) — a single-pass local read. Spaces are
 * rooms, so the central router invalidates `QUERY_KEYS.spaces` on
 * `room.updated` / `room.removed`; a new or left space refreshes here.
 */
export function useSpaces() {
  const dataLayer = useDataLayer();
  return useLocalList(QUERY_KEYS.spaces, () => dataLayer.listSpaces());
}
