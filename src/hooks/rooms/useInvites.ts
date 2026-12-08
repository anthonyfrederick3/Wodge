import { useQuery } from "@tanstack/react-query";
import type { RoomInviteDTO } from "@chat/contracts/dtos/rooms";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";

/**
 * Read the current user's pending room invites from the active data layer.
 *
 * Freshness is event-driven: the central router in `lib/query.ts` invalidates
 * `QUERY_KEYS.invites` on every `room.updated` / `room.removed`, so a newly
 * arrived invite shows up and an accepted/declined one disappears without a
 * manual refetch. Accept an invite with `useJoinRoom` (joinRoom) and decline it
 * with `useLeaveRoom` (leaveRoom).
 */
export function useInvites() {
  const dataLayer = useDataLayer();
  return useQuery<RoomInviteDTO[]>({
    queryKey: QUERY_KEYS.invites,
    queryFn: () => dataLayer.listInvites(),
    staleTime: STALE_TIMES.list,
  });
}
