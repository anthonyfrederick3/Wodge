import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { Page } from "@chat/contracts/dtos/page";
import type { SearchHitDTO, SearchQueryDTO } from "@chat/contracts/dtos/search";
import { useDataLayer } from "../../data/data-layer-context";
import { STALE_TIMES } from "../../lib/query";

const DEFAULT_LIMIT = 50;
const SEARCH_DEBOUNCE_MS = 300;

/**
 * Run a message search. Pass `null` (or a blank `raw`) to stay idle — opening the
 * search box shouldn't fire an empty query. Search is user-initiated and not
 * event-cached, so each distinct query just runs once (TanStack dedupes by the
 * hashed query key, so re-renders with the same term don't refetch).
 */
export function useSearch(query: SearchQueryDTO | null) {
  const dataLayer = useDataLayer();
  const debouncedQuery = useDebouncedSearchQuery(query, SEARCH_DEBOUNCE_MS);
  const enabled = debouncedQuery !== null && debouncedQuery.raw.trim().length > 0;
  const result = useQuery<Page<SearchHitDTO>>({
    queryKey: ["search", debouncedQuery],
    queryFn: () => {
      if (debouncedQuery === null) throw new Error("unreachable: useSearch ran with a null query");
      return dataLayer.search(debouncedQuery, null, DEFAULT_LIMIT);
    },
    enabled,
    placeholderData: keepPreviousData,
    staleTime: STALE_TIMES.list,
  });
  // The query the CURRENTLY-SHOWN data belongs to. While `keepPreviousData` shows
  // the prior query's hits (debounce lag, or the next query still fetching), that
  // is NOT the latest typed/debounced query — so consumers must derive highlight
  // terms + empty labels from THIS, not the raw input, or old hits get labeled as
  // the new term (and a click could jump to a stale result). Tracked via a ref
  // updated only when fresh (non-placeholder) data lands.
  const shownQuery = useRef<SearchQueryDTO | null>(null);
  if (result.data !== undefined && !result.isPlaceholderData) {
    shownQuery.current = debouncedQuery;
  }
  const effectiveQuery = result.data === undefined ? debouncedQuery : shownQuery.current;
  return { ...result, effectiveQuery };
}

function useDebouncedSearchQuery(
  query: SearchQueryDTO | null,
  delayMs: number,
): SearchQueryDTO | null {
  const [debounced, setDebounced] = useState(query);
  const latest = useRef(query);
  latest.current = query;
  const key = searchQueryKey(query);
  useEffect(() => {
    const handle = window.setTimeout(() => {
      setDebounced(latest.current);
    }, delayMs);
    return () => {
      window.clearTimeout(handle);
    };
  }, [key, delayMs]);
  return debounced;
}

function searchQueryKey(query: SearchQueryDTO | null): string {
  return query === null ? "null" : JSON.stringify(query);
}
