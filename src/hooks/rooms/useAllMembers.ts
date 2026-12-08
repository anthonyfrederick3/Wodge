import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import type { MemberDTO, PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import { useDataLayer } from "../../data/data-layer-context";
import { createLimiter } from "../../lib/concurrency";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";
import { MEMBER_PAGE_LIMIT } from "./useMembers";

/**
 * Caps how many of the aggregate's per-room requests (members + power levels,
 * ~2 per room) are in flight at once — an admin managing many rooms would
 * otherwise fire an unbounded storm. Module-level so it bounds the TOTAL across
 * every mounted aggregate, while each query keeps its own TanStack cache +
 * `room.updated` live-invalidation (the fn just funnels its call through here).
 */
const ADMIN_FETCH_LIMIT = createLimiter(6);

/** One user's membership in one manageable room, with the viewer's own level THERE. */
export interface MemberRoomEntry {
  roomId: string;
  roomName: string;
  member: MemberDTO;
  /** The viewer's power level in that room — moderation is gated per room. */
  ownLevel: number;
}

/** One person, aggregated across every manageable room they appear in. */
export interface AggregatedMember {
  userId: string;
  displayName: string;
  avatarMxc?: string;
  memberships: MemberRoomEntry[];
}

/**
 * The manage console's "all members" aggregate (M8): every member of every
 * manageable room/space, grouped by user, each membership carrying the room's
 * own power-level context so per-room moderation gates correctly.
 *
 * Uses the SAME query keys as `useMembers`/`usePowerLevels`, so the cache is
 * shared with the per-room panels and the central router's `room.updated`
 * invalidation keeps this view live (a role change or kick refreshes it).
 */
export function useAllMembers(rooms: { id: string; name: string }[]) {
  const dataLayer = useDataLayer();
  const memberQueries = useQueries({
    queries: rooms.map((room) => ({
      queryKey: QUERY_KEYS.members(room.id),
      queryFn: (): Promise<MemberDTO[]> =>
        ADMIN_FETCH_LIMIT(
          async () => (await dataLayer.listMembers(room.id, null, MEMBER_PAGE_LIMIT)).items,
        ),
      staleTime: STALE_TIMES.detail,
    })),
  });
  const powerQueries = useQueries({
    queries: rooms.map((room) => ({
      queryKey: QUERY_KEYS.powerLevels(room.id),
      queryFn: (): Promise<PowerLevelsDTO> =>
        ADMIN_FETCH_LIMIT(() => dataLayer.getPowerLevels(room.id)),
      staleTime: STALE_TIMES.detail,
    })),
  });

  const isLoading = memberQueries.some((q) => q.isLoading) || powerQueries.some((q) => q.isLoading);
  // Power-level failures are load failures too: moderation gating depends on
  // ownLevel, and silently falling back to 0 would render a healthy-looking
  // view with every action hidden.
  const isError = memberQueries.some((q) => q.isError) || powerQueries.some((q) => q.isError);

  const members = useMemo(() => {
    const byUser = new Map<string, AggregatedMember>();
    rooms.forEach((room, index) => {
      const list = memberQueries[index]?.data;
      if (list === undefined) return;
      const ownLevel = powerQueries[index]?.data?.ownLevel ?? 0;
      for (const member of list) {
        const entry = byUser.get(member.userId) ?? {
          userId: member.userId,
          displayName: member.displayName,
          ...(member.avatarMxc !== undefined ? { avatarMxc: member.avatarMxc } : {}),
          memberships: [],
        };
        entry.memberships.push({ roomId: room.id, roomName: room.name, member, ownLevel });
        byUser.set(member.userId, entry);
      }
    });
    return [...byUser.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
    // useQueries returns a fresh array per render; depending on it directly would
    // defeat the memo. The primitive fingerprints below change exactly when a
    // room list or the underlying data does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    rooms,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    memberQueries.map((q) => q.dataUpdatedAt).join(","),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    powerQueries.map((q) => q.dataUpdatedAt).join(","),
  ]);

  return { members, isLoading, isError };
}
