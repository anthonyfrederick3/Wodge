import { useRooms } from "../../hooks/rooms/useRooms";
import { useSpaceRooms } from "../../hooks/spaces/useSpaceRooms";
import { filterByName, sortForDiscovery } from "../../lib/format";
import { Badge } from "../primitives/Badge";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { DiscoverList } from "./DiscoverList";

/**
 * The member-side "rooms you can join" section for a space: its direct child
 * rooms the user hasn't joined yet (suggested ones first, badged), each with a
 * Join action — the inprocessing steer for newcomers. Sub-spaces are excluded
 * (they have their own discovery section). Renders nothing when there's nothing
 * joinable, so it stays out of the way once you're all in.
 */
export function SpaceSuggestedRooms({
  spaceId,
  onJoined,
  filter = "",
}: {
  spaceId: string;
  onJoined: (roomId: string) => void;
  filter?: string;
}) {
  const spaceRooms = useSpaceRooms(spaceId);
  const rooms = useRooms({ isDm: false });
  const joinedRoomIds = new Set((rooms.data?.items ?? []).map((room) => room.id));

  // Quietly render nothing on load/error — this is supplementary. The rail's
  // "Filter rooms" box applies here too, narrowing joinable rooms as well.
  const candidates = filterByName(
    (spaceRooms.data ?? []).filter((r) => !r.joined && !joinedRoomIds.has(r.id) && !r.isSpace),
    filter,
  ).sort(sortForDiscovery);

  return (
    <DiscoverList
      ariaLabel="Rooms you can join"
      heading="Rooms you can join"
      candidates={candidates}
      renderLeading={(room) => <MediaAvatar name={room.name} mxc={room.avatarMxc} size="sm" />}
      renderBadges={(room) => (room.suggested ? <Badge>Suggested</Badge> : null)}
      onJoined={(room) => {
        onJoined(room.id);
      }}
    />
  );
}
