import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { useSearchSpaces } from "../../hooks/spaces/useSearchSpaces";
import { DirectorySearch } from "./DirectorySearch";
import type { SpaceSelection } from "./SpaceRail";

/**
 * Discover and join public **spaces** from the homeserver directory — the
 * top-level counterpart to {@link RoomSearch} (rooms) and the in-space sub-space
 * discovery. A thin wrapper over {@link DirectorySearch}: joining selects the
 * space in the rail (a space has no timeline, so it must not open as a RoomView),
 * and a direct-join that resolves to a normal room is rejected inline rather than
 * stranding the UI in a broken space context.
 */
export function SpaceSearch({ onJoined }: { onJoined: (space: SpaceSelection) => void }) {
  return (
    <DirectorySearch
      noun="space"
      useResults={useSearchSpaces}
      onJoined={(joined: RoomDTO) => {
        if (!joined.isSpace) return "That’s a room, not a space.";
        onJoined({ id: joined.id, name: joined.name });
        return null;
      }}
    />
  );
}
