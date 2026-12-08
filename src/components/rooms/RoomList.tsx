import { useRooms } from "../../hooks/rooms/useRooms";
import { filterByName } from "../../lib/format";
import { RoomListView } from "./RoomListView";

interface RoomListProps {
  /**
   * Called when the user picks a room. Wiring this is what makes the
   * list actionable; without an `onSelect` the rows still render but
   * don't navigate. Optional so a read-only mount keeps working.
   */
  onSelect?: (roomId: string) => void;
  /** Case-insensitive name filter; empty shows everything. */
  filter?: string;
}

/**
 * Renders the signed-in user's joined non-DM rooms. Direct messages have their
 * own section (see `DmList`), so this list filters them out via
 * `useRooms({ isDm: false })`. Event-driven (no polling) once the SDK bridge is
 * attached. Row layout lives in `RoomListView`. An optional `filter` narrows the
 * already-loaded list by name client-side (instant, no refetch).
 */
export function RoomList({ onSelect, filter = "" }: RoomListProps = {}) {
  const rooms = useRooms({ isDm: false });
  const items = filterByName(rooms.data?.items ?? [], filter);

  return (
    <RoomListView
      isLoading={rooms.isLoading}
      isError={rooms.isError}
      errorMessage={rooms.error?.message}
      items={items}
      onSelect={onSelect}
      loadingLabel="Loading rooms…"
      errorLabel="Couldn't load rooms"
      emptyMessage={
        filter.trim()
          ? "No rooms match your filter."
          : "No rooms yet. Join one from another client and it'll appear here."
      }
    />
  );
}
