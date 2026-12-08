import { useQuery } from "@tanstack/react-query";
import type { MemberDTO, PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";

// Rooms in scope are small enough that one page covers the member list; true
// pagination of the panel is deferred. The cap bounds the request for the rare
// large room. (Shared with the manage console's all-members aggregate.)
export const MEMBER_PAGE_LIMIT = 500;

/**
 * Read a room's joined members (sorted highest-power first by the data layer).
 * Disabled when `roomId` is null so the panel can mount with no room selected.
 * Invalidated via `QUERY_KEYS.members(id)` on `room.updated`.
 */
export function useMembers(roomId: string | null) {
  const dataLayer = useDataLayer();
  return useQuery<MemberDTO[]>({
    queryKey: roomId === null ? ["members", null] : QUERY_KEYS.members(roomId),
    queryFn: async () => {
      if (roomId === null) throw new Error("unreachable: useMembers invoked with null id");
      const page = await dataLayer.listMembers(roomId, null, MEMBER_PAGE_LIMIT);
      return page.items;
    },
    enabled: roomId !== null,
    staleTime: STALE_TIMES.detail,
  });
}

/**
 * Read a room's banned members (for the admin unban view). Disabled when
 * `roomId` is null; invalidated via `QUERY_KEYS.bannedMembers(id)` on
 * `room.updated`.
 */
export function useBannedMembers(roomId: string | null) {
  const dataLayer = useDataLayer();
  return useQuery<MemberDTO[]>({
    queryKey: roomId === null ? ["bannedMembers", null] : QUERY_KEYS.bannedMembers(roomId),
    queryFn: async () => {
      if (roomId === null) throw new Error("unreachable: useBannedMembers invoked with null id");
      const page = await dataLayer.listBannedMembers(roomId, null, MEMBER_PAGE_LIMIT);
      return page.items;
    },
    enabled: roomId !== null,
    staleTime: STALE_TIMES.detail,
  });
}

/**
 * Read a room's power-level state (incl. the current user's `ownLevel`).
 * Disabled when `roomId` is null; invalidated via `QUERY_KEYS.powerLevels(id)`
 * on `room.updated`.
 */
export function usePowerLevels(roomId: string | null) {
  const dataLayer = useDataLayer();
  return useQuery<PowerLevelsDTO>({
    queryKey: roomId === null ? ["powerLevels", null] : QUERY_KEYS.powerLevels(roomId),
    queryFn: () => {
      if (roomId === null) throw new Error("unreachable: usePowerLevels invoked with null id");
      return dataLayer.getPowerLevels(roomId);
    },
    enabled: roomId !== null,
    staleTime: STALE_TIMES.detail,
  });
}
