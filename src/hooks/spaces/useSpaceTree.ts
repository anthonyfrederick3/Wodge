import { useQuery } from "@tanstack/react-query";
import type { SpaceTreeDTO } from "@chat/contracts/dtos/spaces";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";

/**
 * Resolve a space's immediate children (`getSpaceTree`). Disabled while
 * `spaceId` is null (no space selected). Invalidated per space id on
 * `room.updated` so child add/remove refreshes the open space view.
 */
export function useSpaceTree(spaceId: string | null) {
  const dataLayer = useDataLayer();
  return useQuery<SpaceTreeDTO>({
    queryKey: spaceId === null ? ["spaceTree", null] : QUERY_KEYS.spaceTree(spaceId),
    queryFn: () => {
      if (spaceId === null) throw new Error("unreachable: useSpaceTree query ran with a null id");
      return dataLayer.getSpaceTree(spaceId);
    },
    enabled: spaceId !== null,
    staleTime: STALE_TIMES.list,
  });
}
