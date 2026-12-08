import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { TimelineDTO } from "@chat/contracts/dtos/timeline";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";

/** One page of scrollback. The window grows by this on each "load older". */
export const TIMELINE_PAGE_SIZE = 50;

/**
 * Read a room's timeline as a growing window of the latest `limit` events.
 * Disabled when `roomId` is `null`.
 *
 * Scrollback uses a growing window rather than cursor walking: the caller bumps
 * `limit` and the web layer backfills older history from the server to fill it
 * (`getTimeline(roomId, null, limit)`). `data.prevCursor !== null` signals that
 * still-older events exist (drives the "load older" affordance). This keeps the
 * single-key, invalidate-and-refetch model intact — live echoes reconcile the
 * same way they did before pagination.
 *
 * `staleTime` is `Infinity` per the design spec — timelines are pure
 * event-driven. The central router invalidates `["timeline", roomId]` (a prefix
 * of this key) on every `timeline.event`, so live messages refresh without
 * polling. `limit` is part of the key so growing the window refetches; older
 * windows stay cached and `keepPreviousData` avoids a blank flash mid-grow.
 */
export function useTimeline(roomId: string | null, limit: number = TIMELINE_PAGE_SIZE) {
  const dataLayer = useDataLayer();
  return useQuery<TimelineDTO>({
    queryKey: roomId === null ? ["timeline", null] : [...QUERY_KEYS.timeline(roomId), limit],
    queryFn: () => {
      if (roomId === null) {
        throw new Error("unreachable: useTimeline invoked with null id");
      }
      return dataLayer.getTimeline(roomId, null, limit);
    },
    enabled: roomId !== null,
    staleTime: STALE_TIMES.timeline,
    placeholderData: keepPreviousData,
  });
}
