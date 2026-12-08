import { useQuery, type QueryKey } from "@tanstack/react-query";
import { STALE_TIMES } from "../../lib/query";

/**
 * Shared read hook for the user's OWN fully-local lists (rooms / DMs / spaces).
 * These come whole from the in-memory sync store — a single-pass array, not a
 * paginated read (see the data-layer contract). Freshness is event-driven: the
 * central router in `lib/query.ts` invalidates the relevant key on
 * `room.updated` / `room.removed`.
 *
 * Wraps the array as `{ items }` so call sites keep reading `.data?.items`.
 */
export function useLocalList<T>(queryKey: QueryKey, fetch: () => Promise<T[]>) {
  return useQuery<{ items: T[] }>({
    queryKey,
    queryFn: async () => ({ items: await fetch() }),
    staleTime: STALE_TIMES.list,
  });
}
