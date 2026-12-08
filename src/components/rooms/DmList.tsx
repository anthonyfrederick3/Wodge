import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { useDms } from "../../hooks/rooms/useDms";
import { filterByName } from "../../lib/format";
import { formatRelative } from "../../lib/relative-time";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { Badge } from "../primitives/Badge";
import { UnreadBadge } from "../primitives/UnreadBadge";
import { RoomListView, RoomRowShell } from "./RoomListView";

interface DmListProps {
  /** Called when the user picks a DM; the parent navigates to that room. */
  onSelect?: (roomId: string) => void;
  /** Case-insensitive name filter; empty shows everything. */
  filter?: string;
}

/**
 * Renders the signed-in user's direct messages. Reads from `useDms`
 * (`listDms`), which sits under the shared room-list cache prefix so a newly
 * created DM appears here on the next `room.updated`. Rows are DM-specialized
 * (`DmRow`): the partner's presence stands in for the room's member count. An
 * optional `filter` narrows by name (the DM's name is the other person).
 */
export function DmList({ onSelect, filter = "" }: DmListProps = {}) {
  const dms = useDms();
  const items = filterByName(dms.data?.items ?? [], filter);

  return (
    <RoomListView
      isLoading={dms.isLoading}
      isError={dms.isError}
      errorMessage={dms.error?.message}
      items={items}
      onSelect={onSelect}
      loadingLabel="Loading direct messages…"
      errorLabel="Couldn't load direct messages"
      emptyMessage={
        filter.trim()
          ? "No direct messages match your filter."
          : "No direct messages yet. Start one above."
      }
      renderRow={(room) => <DmRow key={room.id} room={room} onSelect={onSelect} />}
    />
  );
}

/**
 * A direct-message row. The DM's `name` + `avatarMxc` already resolve to the other person
 * (Matrix sets the DM room's name/avatar to the partner), so the row renders straight from the
 * room DTO — no per-row member fetch. (It used to call `useMembers` per row to show the
 * partner's presence, which fired N member queries on the home screen and defeated the
 * lazy-load-members win, N8. Presence now lives in the open DM view, where members are loaded.)
 */
function DmRow({
  room,
  onSelect,
}: {
  room: RoomDTO;
  onSelect: ((roomId: string) => void) | undefined;
}) {
  return (
    <RoomRowShell roomId={room.id} onSelect={onSelect}>
      <MediaAvatar name={room.name} mxc={room.avatarMxc} />
      <div className="flex min-w-0 flex-1 flex-col text-left">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium">{room.name}</span>
          {room.encryption.kind === "e2ee" && <Badge title="End-to-end encrypted">E2EE</Badge>}
        </div>
        <span className="text-xs text-fg-muted">{formatRelative(room.lastActivityTs)}</span>
      </div>
      <UnreadBadge total={room.unread.total} highlight={room.unread.highlight} />
    </RoomRowShell>
  );
}
