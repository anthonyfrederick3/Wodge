import { useQuery } from "@tanstack/react-query";
import type { SpaceRoomDTO } from "@chat/contracts/dtos/spaces";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";

/**
 * A space's direct child rooms with full metadata (`getSpaceRooms`, hierarchy-
 * backed) — including rooms not yet joined. Powers the member-side discover/join
 * view. Invalidated on any `room.updated` / `room.removed` (the router
 * prefix-matches `["spaceRooms"]`), so joining a child refreshes the list.
 */
export function useSpaceRooms(spaceId: string) {
  const dataLayer = useDataLayer();
  return useQuery<SpaceRoomDTO[]>({
    queryKey: QUERY_KEYS.spaceRooms(spaceId),
    queryFn: () => dataLayer.getSpaceRooms(spaceId),
    staleTime: STALE_TIMES.list,
  });
}
