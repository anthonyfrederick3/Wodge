import { useMemo, useState, type ReactNode } from "react";
import { useRooms } from "../../hooks/rooms/useRooms";
import { useSpaces } from "../../hooks/spaces/useSpaces";
import { filterByName, memberCount } from "../../lib/format";
import { canManageRoom } from "../../lib/rbac";
import { AsyncStates } from "../primitives/AsyncStates";
import { Badge } from "../primitives/Badge";
import { Button } from "../primitives/Button";
import { Input } from "../primitives/Input";
import { useIsServerAdmin } from "../../hooks/admin/useServerAdmin";
import { ManageAllMembers } from "./ManageAllMembers";
import { ManageServerRooms } from "./ManageServerRooms";
import { ManageServerUsers } from "./ManageServerUsers";
import { ManageSpace } from "./ManageSpace";
import { RoomInfoPanel } from "./RoomInfoPanel";

interface Selection {
  kind: "space" | "room" | "members" | "serverUsers" | "serverRooms";
  id: string;
  name: string;
}

/**
 * The "manage" mode console: an administration-focused view, separate from the
 * chat shell, listing the spaces and rooms you're in and opening each one's
 * existing management surface (`ManageSpace` / `RoomInfoPanel`) in a detail pane.
 *
 * This first slice covers what you can manage with your own token + power levels
 * (i.e. the rooms/spaces you're a member of). Org-wide oversight and
 * server-level user admin (the Synapse Admin API) are later M8 slices, gated on
 * the server-admin auth decision in the roadmap.
 *
 * Responsive like the chat shell: the list fills the screen on mobile until an
 * item is opened, then the detail takes over (with its own back/close).
 */
export function ManageConsole({ onExit }: { onExit: () => void }) {
  const spaces = useSpaces();
  const rooms = useRooms({ isDm: false });
  // Server-level user admin only appears when the HOMESERVER accepts this
  // account on the Admin API (model A) — the probe never grants anything.
  const isServerAdmin = useIsServerAdmin();
  const [selected, setSelected] = useState<Selection | null>(null);
  const [filter, setFilter] = useState("");
  // Each list section folds away independently. Filtering force-expands them
  // (below) so matches stay visible regardless — same behavior as the rail.
  const [spacesCollapsed, setSpacesCollapsed] = useState(false);
  const [roomsCollapsed, setRoomsCollapsed] = useState(false);

  // Only what you actually administer — the console is for managing, not browsing.
  const manageableSpaces = (spaces.data?.items ?? []).filter((s) => s.canManage);
  const manageableRooms = (rooms.data?.items ?? []).filter(canManageRoom);
  const spaceItems = filterByName(manageableSpaces, filter);
  const roomItems = filterByName(manageableRooms, filter);
  const filtering = filter.trim().length > 0;
  // The people aggregate spans EVERY manageable room/space (not the filtered
  // sidebar view — the filter narrows navigation, not the member corpus).
  // Memoized by the actual ids/names: a fresh array each render would bust
  // useAllMembers' own useMemo and re-aggregate on every parent render (P2).
  const memberRoomsKey = JSON.stringify(
    [...manageableSpaces, ...manageableRooms].map((r) => [r.id, r.name]),
  );
  const memberRooms = useMemo(
    () => [...manageableSpaces, ...manageableRooms].map((r) => ({ id: r.id, name: r.name })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the fingerprint above
    [memberRoomsKey],
  );
  const isLoading = spaces.isLoading || rooms.isLoading;
  const isError = spaces.isError || rooms.isError;

  return (
    <div className="flex h-full min-h-0">
      <div
        className={`${
          selected === null ? "flex" : "hidden md:flex"
        } h-full min-h-0 w-full flex-col border-r border-border bg-surface md:w-80 md:flex-none`}
      >
        <header className="shrink-0 space-y-2.5 border-b border-border px-3 py-3">
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-sm font-semibold tracking-tight">Manage</h1>
            <Button variant="secondary" size="sm" onClick={onExit}>
              Done
            </Button>
          </div>
          <Input
            type="search"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
            }}
            placeholder="Filter rooms & spaces…"
            aria-label="Filter rooms and spaces"
            className="text-sm"
          />
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <AsyncStates
            isLoading={isLoading}
            isError={isError}
            errorMessage={spaces.error?.message ?? rooms.error?.message}
            // A server admin always has content (the Users / All-rooms sections
            // below), so the room/space lists being empty isn't an empty console.
            isEmpty={
              spaceItems.length === 0 && roomItems.length === 0 && isServerAdmin.data !== true
            }
            loadingLabel="Loading…"
            errorLabel="Couldn't load your rooms and spaces"
            emptyLabel={
              filter.trim() ? "Nothing matches your filter." : "You're not in any rooms or spaces."
            }
            className="px-1 py-2 text-sm"
          >
            {/* Server-level user admin — homeserver-gated (see isServerAdmin). */}
            {isServerAdmin.data === true && (
              <button
                type="button"
                onClick={() => {
                  setSelected({ kind: "serverUsers", id: "__server_users__", name: "Users" });
                }}
                className={`mb-2 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition hover:bg-surface-muted ${
                  selected?.kind === "serverUsers" ? "bg-surface-muted font-medium" : ""
                }`}
              >
                <span className="min-w-0 flex-1 truncate">Users</span>
                <Badge>server</Badge>
              </button>
            )}
            {isServerAdmin.data === true && (
              <button
                type="button"
                onClick={() => {
                  setSelected({ kind: "serverRooms", id: "__server_rooms__", name: "All rooms" });
                }}
                className={`mb-2 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition hover:bg-surface-muted ${
                  selected?.kind === "serverRooms" ? "bg-surface-muted font-medium" : ""
                }`}
              >
                <span className="min-w-0 flex-1 truncate">All rooms</span>
                <Badge>server</Badge>
              </button>
            )}
            {/* The cross-room people aggregate, pinned above the per-object lists. */}
            {memberRooms.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSelected({ kind: "members", id: "__members__", name: "All members" });
                }}
                className={`mb-2 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition hover:bg-surface-muted ${
                  selected?.kind === "members" ? "bg-surface-muted font-medium" : ""
                }`}
              >
                <span className="min-w-0 flex-1 truncate">All members</span>
                <Badge>people</Badge>
              </button>
            )}
            <ManageList
              title="Spaces"
              items={spaceItems.map((s) => ({ id: s.id, name: s.name }))}
              isSpace
              selectedId={selected?.id ?? null}
              collapsed={spacesCollapsed && !filtering}
              onToggleCollapse={() => {
                setSpacesCollapsed((c) => !c);
              }}
              onSelect={(item) => {
                setSelected({ kind: "space", ...item });
              }}
            />
            <ManageList
              title="Rooms"
              items={roomItems.map((r) => ({ id: r.id, name: r.name, count: r.memberCount }))}
              isSpace={false}
              selectedId={selected?.id ?? null}
              collapsed={roomsCollapsed && !filtering}
              onToggleCollapse={() => {
                setRoomsCollapsed((c) => !c);
              }}
              onSelect={(item) => {
                setSelected({ kind: "room", ...item });
              }}
            />
          </AsyncStates>
        </div>
      </div>

      <div
        className={`${
          selected === null ? "hidden md:flex" : "flex"
        } min-h-0 min-w-0 flex-1 flex-col`}
      >
        {selected === null ? (
          <div className="flex h-full items-center justify-center p-8 text-center text-sm text-fg-muted">
            Select a room or space to manage.
          </div>
        ) : (
          <ManageDetail
            title={selected.name}
            onBack={() => {
              setSelected(null);
            }}
          >
            {selected.kind === "serverRooms" ? (
              <ManageServerRooms />
            ) : selected.kind === "serverUsers" ? (
              <ManageServerUsers />
            ) : selected.kind === "members" ? (
              <ManageAllMembers rooms={memberRooms} />
            ) : selected.kind === "space" ? (
              <ManageSpace spaceId={selected.id} />
            ) : (
              <RoomInfoPanel roomId={selected.id} />
            )}
          </ManageDetail>
        )}
      </div>
    </div>
  );
}

interface ListItem {
  id: string;
  name: string;
  count?: number;
}

/**
 * One titled section of the picker; renders nothing when it has no items. A
 * chevron folds the section away (controlled by the caller, mirroring the rail's
 * `ConversationSection` so the two surfaces feel the same).
 */
function ManageList({
  title,
  items,
  isSpace,
  selectedId,
  onSelect,
  collapsed = false,
  onToggleCollapse,
}: {
  title: string;
  items: ListItem[];
  isSpace: boolean;
  selectedId: string | null;
  onSelect: (item: { id: string; name: string }) => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}) {
  if (items.length === 0) return null;
  return (
    <section aria-label={title} className="mb-2 flex flex-col">
      <div className="flex items-center justify-between px-2 pb-1 pt-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-fg-muted">{title}</h2>
        {onToggleCollapse !== undefined && (
          <button
            type="button"
            aria-label={`${collapsed ? "Expand" : "Collapse"} ${title}`}
            aria-expanded={!collapsed}
            onClick={onToggleCollapse}
            className="flex h-5 w-5 items-center justify-center rounded text-xs leading-none text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
          >
            {collapsed ? "⌄" : "⌃"}
          </button>
        )}
      </div>
      {!collapsed && (
        <ul className="flex flex-col">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                aria-current={selectedId === item.id}
                onClick={() => {
                  onSelect({ id: item.id, name: item.name });
                }}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-surface-muted focus:bg-surface-muted focus:outline-none ${
                  selectedId === item.id ? "bg-surface-muted" : ""
                }`}
              >
                <span className="min-w-0 flex-1 truncate text-sm">{item.name}</span>
                {isSpace && <Badge>Space</Badge>}
                {item.count !== undefined && (
                  <span className="shrink-0 text-xs text-fg-muted">{memberCount(item.count)}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Detail-pane header (back + title) wrapping a management surface. */
function ManageDetail({
  title,
  onBack,
  children,
}: {
  title: string;
  onBack: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <Button variant="ghost" size="sm" onClick={onBack} className="md:hidden" aria-label="Back">
          ←
        </Button>
        <h2 className="truncate text-sm font-semibold">{title}</h2>
        <Button variant="ghost" size="sm" onClick={onBack} className="ml-auto" aria-label="Close">
          ✕
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">{children}</div>
    </div>
  );
}
