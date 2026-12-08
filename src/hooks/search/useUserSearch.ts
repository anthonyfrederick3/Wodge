import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { UserSearchResultDTO } from "@chat/contracts/dtos/admin";
import { useDataLayer } from "../../data/data-layer-context";

const RESULT_LIMIT = 8;

/**
 * People matching `term` by display name or user id: the suggestions under an
 * invite or new-DM field. Disabled while the term is blank. `keepPreviousData`
 * keeps the last suggestions on screen while the next keystroke loads, so the
 * list doesn't flicker. A failed search just shows no suggestions: the field
 * still accepts a typed user id.
 */
export function useUserSearch(term: string) {
  const dataLayer = useDataLayer();
  const q = term.trim();
  return useQuery<UserSearchResultDTO[]>({
    queryKey: ["userSearch", q],
    queryFn: () => dataLayer.searchUsers(q, RESULT_LIMIT),
    enabled: q.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}
