import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { PublicRoomDTO } from "@chat/contracts/dtos/rooms";
import { useDataLayer } from "../../data/data-layer-context";

const RESULT_LIMIT = 30;

/**
 * Search the homeserver's public **room** or **space** directory — the shared
 * body behind `useSearchRooms` / `useSearchSpaces` (only the directory kind, and
 * thus the data-layer method + query-key prefix, differ). Disabled until `query`
 * is non-empty so an empty box doesn't list the whole directory;
 * `keepPreviousData` keeps the last results visible while a new term loads,
 * avoiding a flash between keystrokes.
 */
export function useDirectorySearch(kind: "rooms" | "spaces", query: string) {
  const dataLayer = useDataLayer();
  const term = query.trim();
  return useQuery<PublicRoomDTO[]>({
    queryKey: [kind === "spaces" ? "publicSpaces" : "publicRooms", term],
    queryFn: async () => {
      const page =
        kind === "spaces"
          ? await dataLayer.searchPublicSpaces(term, null, RESULT_LIMIT)
          : await dataLayer.searchPublicRooms(term, null, RESULT_LIMIT);
      return page.items;
    },
    enabled: term.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}
