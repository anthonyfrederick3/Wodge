import { useQueryClient } from "@tanstack/react-query";
import { useSpaceRooms } from "../../hooks/spaces/useSpaceRooms";
import { filterByName, sortForDiscovery } from "../../lib/format";
import { QUERY_KEYS } from "../../lib/query";
import { Badge } from "../primitives/Badge";
import { DiscoverList } from "./DiscoverList";
import type { SpaceSelection } from "./SpaceRail";

/**
 * Discoverable **sub-spaces** of the selected space: its direct child spaces the
 * user hasn't joined (hierarchy-backed `getSpaceRooms`, so `isSpace` comes from
 * the real `room_type` even for unjoined children — unlike `getSpaceTree`, which
 * can only classify what's in the local store). Joining drills straight in via
 * `onJoined`. The counterpart to {@link SpaceSubspacesList} (already-joined
 * sub-spaces). Renders nothing when there's nothing new to join.
 */
export function SpaceDiscoverSubspaces({
  spaceId,
  onJoined,
  filter = "",
}: {
  spaceId: string;
  onJoined: (sub: SpaceSelection) => void;
  filter?: string;
}) {
  const spaceRooms = useSpaceRooms(spaceId);
  const queryClient = useQueryClient();

  const candidates = filterByName(
    (spaceRooms.data ?? []).filter((r) => r.isSpace && !r.joined),
    filter,
  ).sort(sortForDiscovery);

  return (
    <DiscoverList
      ariaLabel="Spaces you can join"
      heading="Spaces you can join"
      candidates={candidates}
      renderBadges={(sub) => (
        <>
          <Badge>Space</Badge>
          {sub.suggested ? <Badge>Suggested</Badge> : null}
        </>
      )}
      onJoined={(sub) => {
        // The parent's getSpaceTree classified this child as a room while
        // unjoined; now joined it's a space. The central router only invalidates
        // the joined child's own tree, so refresh the parent's here — otherwise
        // SpaceSubspacesList keeps the stale "hidden room" classification and the
        // freshly-joined sub-space disappears from both lists.
        void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.spaceTree(spaceId) });
        onJoined({ id: sub.id, name: sub.name });
      }}
    />
  );
}
