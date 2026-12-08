import { useQuery } from "@tanstack/react-query";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";

/**
 * Read a single room's detail (join rule, history visibility, canonical
 * alias, spaceIds — everything beyond the list-row shape) by id.
 *
 * Disabled when `roomId` is `null` so the room view can mount with no
 * room selected without firing a query. Cache key is `QUERY_KEYS.room(id)`;
 * the central event router invalidates that same key on `room.updated`
 * and `room.removed` so renames / topic / member-count changes refresh
 * the open header, and a leaving / kick surfaces as a NotFound error
 * the UI can react to.
 */
export function useRoom(roomId: string | null) {
  const dataLayer = useDataLayer();
  return useQuery<RoomDetailDTO>({
    queryKey: roomId === null ? ["room", null] : QUERY_KEYS.room(roomId),
    queryFn: () => {
      if (roomId === null) {
        // Disabled queries don't reach the fetcher; this guard is a
        // type-narrow for the call below.
        throw new Error("unreachable: useRoom invoked with null id");
      }
      return dataLayer.getRoom(roomId);
    },
    enabled: roomId !== null,
    staleTime: STALE_TIMES.detail,
  });
}
