import type { ReactNode } from "react";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { useRetroLive } from "../../board/ceremonies/useRetroLive";
import { memberCount } from "../../lib/format";
import { formatRelative } from "../../lib/relative-time";
import { AsyncStates } from "../primitives/AsyncStates";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { Badge } from "../primitives/Badge";
import { UnreadBadge } from "../primitives/UnreadBadge";
import { LockIcon } from "../primitives/icons";

interface RoomListViewProps {
  isLoading: boolean;
  isError: boolean;
  /** Message from the failed query, appended after `errorLabel`. */
  errorMessage: string | undefined;
  items: RoomDTO[];
  onSelect: ((roomId: string) => void) | undefined;
  /** Polite live-region text shown while loading (e.g. "Loading rooms…"). */
  loadingLabel: string;
  /** Prefix for the error line (e.g. "Couldn't load rooms"). */
  errorLabel: string;
  /** Copy shown when the list is empty. */
  emptyMessage: string;
  /**
   * The currently open room, so its row wears the active highlight. Ignored
   * when a custom `renderRow` owns the row markup.
   */
  selectedRoomId?: string | null;
  /**
   * Override how each row renders. Defaults to the standard room row; `DmList`
   * passes a DM-specific row. The callback owns the React `key`.
   */
  renderRow?: (room: RoomDTO) => ReactNode;
}

/**
 * Presentational room/DM list: renders the loading / error / empty / populated
 * states and the surrounding list. Both `RoomList` and `DmList` feed it a query
 * result and their own copy, so the state handling stays in one place; the row
 * itself is pluggable via `renderRow`.
 *
 * When `onSelect` is provided each row is a focusable button (keyboard
 * accessible) that calls it with the room id; the parent owns navigation.
 */
export function RoomListView({
  isLoading,
  isError,
  errorMessage,
  items,
  onSelect,
  loadingLabel,
  errorLabel,
  emptyMessage,
  selectedRoomId,
  renderRow,
}: RoomListViewProps) {
  const row =
    renderRow ??
    ((room) => (
      <RoomRow
        key={room.id}
        room={room}
        onSelect={onSelect}
        selected={room.id === selectedRoomId}
      />
    ));

  return (
    <AsyncStates
      isLoading={isLoading}
      isError={isError}
      errorMessage={errorMessage}
      isEmpty={items.length === 0}
      loadingLabel={loadingLabel}
      errorLabel={errorLabel}
      emptyLabel={emptyMessage}
    >
      {/* overflow-hidden clips each row's square hover/selected background to the
          list's rounded corners — otherwise the top and bottom rows' highlight
          pokes out past the rounded-lg edge. */}
      <ul className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface">
        {items.map(row)}
      </ul>
    </AsyncStates>
  );
}

/**
 * The clickable row shell shared by every list row. When `onSelect` is set the
 * row is a focusable button; otherwise it's a plain `li`. Keeps the
 * navigation/accessibility behavior identical across room and DM rows.
 */
export function RoomRowShell({
  roomId,
  onSelect,
  selected,
  children,
}: {
  roomId: string;
  onSelect: ((roomId: string) => void) | undefined;
  selected?: boolean;
  children: ReactNode;
}) {
  // content-visibility:auto lets the browser skip layout/paint for off-screen
  // rows (same treatment as message bubbles). contain-intrinsic-size reserves an
  // estimated row height (~4rem: avatar + two text lines + padding) so the
  // scrollbar stays stable; `auto` then remembers each row's real size once seen.
  const cv = "[content-visibility:auto] [contain-intrinsic-size:auto_4rem]";
  if (onSelect) {
    return (
      <li className={cv}>
        <button
          type="button"
          aria-current={selected ? "true" : undefined}
          onClick={() => {
            onSelect(roomId);
          }}
          className={`flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-surface-muted focus:bg-surface-muted focus:outline-none ${
            selected ? "bg-surface-muted" : ""
          }`}
        >
          {children}
        </button>
      </li>
    );
  }
  return <li className={`flex items-center gap-3 px-4 py-3 ${cv}`}>{children}</li>;
}

function RoomRow({
  room,
  onSelect,
  selected,
}: {
  room: RoomDTO;
  onSelect: ((roomId: string) => void) | undefined;
  selected?: boolean;
}) {
  return (
    <RoomRowShell roomId={room.id} onSelect={onSelect} selected={selected ?? false}>
      <RoomRowBody room={room} selected={selected ?? false} />
    </RoomRowShell>
  );
}

/**
 * The visual contents of a channel/room row — leading join-rule glyph, avatar,
 * name + badges, member/activity line, and the trailing live/unread indicators.
 * Split out of {@link RoomRow} so the org sidebar can reuse the exact same body
 * inside its own drag-enabled row shell (a plain `<button>` sibling of the
 * "Move to category" menu) and inside the drag overlay, without re-deriving any
 * of the row's presentation.
 */
export function RoomRowBody({
  room,
  selected = false,
  spaceNames,
}: {
  room: RoomDTO;
  selected?: boolean;
  /**
   * The spaces this channel is in, shown on Home so a channel's home is
   * visible from the flat list. Left out inside a space, where it's implied.
   */
  spaceNames?: string[] | undefined;
}) {
  // The live signal escaping the Activities hub to the room list
  // (room-activities design §2.5). A sync-cache read per row, re-taken only
  // on that room's structural updates; layers without ceremonies answer
  // false and the badge simply never exists (see useRetroLive).
  const retroLive = useRetroLive(room.id);
  // Join-rule iconography: a lock only for invite-only channels, `#` for
  // everything open (public/restricted/knock). Driven off the join rule, never
  // encryption (that keeps its own trailing E2EE badge). The glyph is decorative
  // — the meaning rides on the `title` tooltip.
  const inviteOnly = room.joinRule === "invite";
  // Unread rows lean heavier so the eye lands on them — but not the active row,
  // which is already distinguished by its highlight.
  const unread = room.unread.total > 0 && !selected;
  return (
    <>
      <span
        aria-hidden="true"
        title={inviteOnly ? "Invite-only channel" : "Public channel"}
        className="shrink-0 text-fg-muted"
      >
        {inviteOnly ? <LockIcon /> : "#"}
      </span>
      <MediaAvatar name={room.name} mxc={room.avatarMxc} />
      <div className="flex min-w-0 flex-1 flex-col text-left">
        <div className="flex items-center gap-2">
          <span className={`truncate ${unread ? "font-semibold" : "font-medium"}`}>
            {room.name}
          </span>
          {room.isSpace && <Badge>Space</Badge>}
          {room.encryption.kind === "e2ee" && <Badge title="End-to-end encrypted">E2EE</Badge>}
        </div>
        <span className="truncate text-xs text-fg-muted">
          {/* The space comes first: on a narrow rail the line truncates, and
              where the channel lives matters more than its member count. */}
          {spaceNames !== undefined && spaceNames.length > 0 && (
            <span className="text-fg">in {spaceNames.join(", ")} · </span>
          )}
          {memberCount(room.memberCount)}
          {" · "}
          {formatRelative(room.lastActivityTs)}
        </span>
      </div>
      {retroLive && <RetroLiveBadge />}
      <UnreadBadge total={room.unread.total} highlight={room.unread.highlight} />
    </>
  );
}

/**
 * The compact live indicator a room row wears while a retro runs — the
 * unread pill's shape in the unread pill's position, because both mean
 * "something is happening in here": primary-tinted, trailing, and gone the
 * moment it stops being true.
 */
function RetroLiveBadge() {
  return (
    <span
      aria-label="Retro live"
      title="A retro is running"
      className="rounded-full bg-primary px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-primary-fg"
    >
      Live
    </span>
  );
}
