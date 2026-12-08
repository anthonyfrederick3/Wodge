import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { useSearchRooms } from "../../hooks/rooms/useSearchRooms";
import { DirectorySearch } from "./DirectorySearch";

/**
 * Search the public room directory and join from the results. Replaces the old
 * exact "join by alias" box: typing a name now discovers rooms instead of
 * blindly attempting (and 404-ing on) an alias that may not exist. A thin
 * wrapper over {@link DirectorySearch} (the room flow always treats a join as a
 * success and hands the room id back).
 */
export function RoomSearch({ onJoined }: { onJoined: (roomId: string) => void }) {
  return (
    <DirectorySearch
      noun="channel"
      useResults={useSearchRooms}
      onJoined={(joined: RoomDTO) => {
        onJoined(joined.id);
        return null;
      }}
    />
  );
}
