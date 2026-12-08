import { useQueries } from "@tanstack/react-query";
import type { SpaceTreeDTO } from "@chat/contracts/dtos/spaces";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";
import { useSpaces } from "./useSpaces";

const NONE: ReadonlyMap<string, string[]> = new Map();

/**
 * For each channel, the names of the spaces it sits in, so Home's flat channel
 * list can say "general · Field Office" instead of leaving people to guess.
 *
 * Built from each joined space's tree, under the same query key as
 * `useSpaceTree`: a space opened in the rail and this label share one cache
 * entry, and both refresh on the same `room.updated` invalidation. A channel in
 * no space is absent from the map.
 */
export function useChannelSpaces(): ReadonlyMap<string, string[]> {
  const dataLayer = useDataLayer();
  const spaces = useSpaces();
  const trees = useQueries({
    queries: (spaces.data?.items ?? []).map((space) => ({
      queryKey: QUERY_KEYS.spaceTree(space.id),
      queryFn: (): Promise<SpaceTreeDTO> => dataLayer.getSpaceTree(space.id),
      staleTime: STALE_TIMES.list,
    })),
  });

  const loaded = trees.flatMap((t) => (t.data ? [t.data] : []));
  if (loaded.length === 0) return NONE;
  const bySpace = new Map<string, string[]>();
  for (const tree of loaded) {
    for (const child of tree.children) {
      if (child.kind !== "room") continue;
      const names = bySpace.get(child.id) ?? [];
      names.push(tree.space.name);
      bySpace.set(child.id, names);
    }
  }
  return bySpace;
}
