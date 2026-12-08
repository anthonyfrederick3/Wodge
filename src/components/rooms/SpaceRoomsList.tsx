import { useRooms } from "../../hooks/rooms/useRooms";
import { useSpaceTree } from "../../hooks/spaces/useSpaceTree";
import { filterByName } from "../../lib/format";
import { RoomListView } from "./RoomListView";

/**
 * The rooms of a selected space: the intersection of the space's child rooms
 * (`getSpaceTree`) with the rooms the user has actually joined (`useRooms`), so
 * rows carry full room data and render identically to the main Rooms list.
 * Sub-spaces and not-yet-joined suggested rooms are out of scope for this view.
 */
export function SpaceRoomsList({
  spaceId,
  onSelect,
  filter = "",
}: {
  spaceId: string;
  onSelect?: (roomId: string) => void;
  filter?: string;
}) {
  const tree = useSpaceTree(spaceId);
  const rooms = useRooms({ isDm: false });

  const childRoomIds = new Set(
    (tree.data?.children ?? []).filter((c) => c.kind === "room").map((c) => c.id),
  );
  const joined = (rooms.data?.items ?? []).filter((r) => childRoomIds.has(r.id));
  const items = filterByName(joined, filter);

  return (
    <RoomListView
      isLoading={tree.isLoading || rooms.isLoading}
      isError={tree.isError || rooms.isError}
      errorMessage={tree.error?.message ?? rooms.error?.message}
      items={items}
      onSelect={onSelect}
      loadingLabel="Loading rooms…"
      errorLabel="Couldn't load this space"
      emptyMessage={
        filter.trim() ? "No rooms match your filter." : "No rooms you've joined in this space yet."
      }
    />
  );
}
