import { useMemo, useState, type ReactNode } from "react";
import { useAllMembers } from "../../hooks/rooms/useAllMembers";
import { useRooms } from "../../hooks/rooms/useRooms";
import { useSpaces } from "../../hooks/spaces/useSpaces";
import { useIsServerAdmin, useServerRooms, useServerUsers } from "../../hooks/admin/useServerAdmin";
import { filterByName, memberCount } from "../../lib/format";
import { canManageRoom } from "../../lib/rbac";
import { AsyncStates } from "../primitives/AsyncStates";
import { Button } from "../primitives/Button";
import {
  ArrowLeftIcon,
  BoardIcon,
  ChevronRightIcon,
  CloseIcon,
  LockIcon,
  UsersIcon,
} from "../primitives/icons";
import { Input } from "../primitives/Input";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { ManageAllMembers } from "./ManageAllMembers";
import { ManageServerRooms } from "./ManageServerRooms";
import { CreateUserButton, ManageServerUsers } from "./ManageServerUsers";
import { ManageSpace } from "./ManageSpace";
import { RoomInfoPanel } from "./RoomInfoPanel";
import { excludeServiceAccounts, useServiceAccounts } from "./useServiceAccounts";

type SelectionKind = "space" | "room" | "members" | "serverUsers" | "serverRooms";
interface Selection {
  kind: SelectionKind;
  id: string;
  name: string;
}

/** Mirrors ADMIN_PAGE_LIMIT in useServerAdmin: a full page IS the count, capped. */
const ADMIN_LIST_LIMIT = 500;

/**
 * The "manage" mode console. A full-width **home** — a dashboard of destinations
 * (server administration, the spaces and rooms you manage) — that you drill into;
 * picking one replaces the home with that section and a back button, on desktop
 * and mobile alike. Replaces the old 320px picker rail.
 *
 * Scope follows authority: the server-administration cards appear only when the
 * HOMESERVER accepts this account on the Admin API (model A — the probe grants
 * nothing); the spaces/rooms are the ones your own power levels let you manage.
 */
export function ManageConsole({ onExit }: { onExit: () => void }) {
  const spaces = useSpaces();
  const rooms = useRooms({ isDm: false });
  const isServerAdmin = useIsServerAdmin();
  const [selected, setSelected] = useState<Selection | null>(null);
  const [filter, setFilter] = useState("");
  // Each list section folds from its own header (top-accessible, so you never
  // scroll a long list to collapse it); a search force-expands them below.
  const [spacesCollapsed, setSpacesCollapsed] = useState(false);
  const [roomsCollapsed, setRoomsCollapsed] = useState(false);

  // Only what you actually administer — the console is for managing, not browsing.
  const manageableSpaces = (spaces.data?.items ?? []).filter((s) => s.canManage);
  const manageableRooms = (rooms.data?.items ?? []).filter(canManageRoom);
  const spaceItems = filterByName(manageableSpaces, filter);
  const roomItems = filterByName(manageableRooms, filter);
  const needle = filter.trim();

  // The people aggregate spans EVERY manageable room/space (not the filtered
  // view — the search narrows navigation, not the member corpus). Memoized by the
  // actual ids/names so a fresh array each render doesn't re-aggregate (P2).
  const memberRoomsKey = JSON.stringify(
    [...manageableSpaces, ...manageableRooms].map((r) => [r.id, r.name]),
  );
  const memberRooms = useMemo(
    () => [...manageableSpaces, ...manageableRooms].map((r) => ({ id: r.id, name: r.name })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the fingerprint above
    [memberRoomsKey],
  );

  const isAdmin = isServerAdmin.data === true;
  // Counts for the destination cards. These reuse the very queries each section
  // runs, so the number is warm and drilling in is instant; the admin lists only
  // fetch for a server admin. A count is the loaded page length — exact under the
  // page cap, "500+" above it (a precise total would need an admin-API `total`).
  const serverUsers = useServerUsers({ enabled: isAdmin });
  const serverRooms = useServerRooms({ enabled: isAdmin });
  const { members } = useAllMembers(memberRooms);
  const serviceIds = useServiceAccounts();
  const people = useMemo(() => excludeServiceAccounts(members, serviceIds), [members, serviceIds]);
  const peopleStat = people.length > 0 ? String(people.length) : undefined;

  const isLoading = spaces.isLoading || rooms.isLoading;
  const isError = spaces.isError || rooms.isError;

  if (selected !== null) {
    return (
      <ManageDetail
        title={selected.name}
        onBack={() => {
          setSelected(null);
        }}
        onExit={onExit}
        action={selected.kind === "serverUsers" ? <CreateUserButton /> : undefined}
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
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2.5">
        {/* Left back to leave the console — the same left-affordance every app
            surface uses; the drilled-in sections put back here too. */}
        <button
          type="button"
          onClick={onExit}
          aria-label="Back"
          className="flex h-8 w-8 items-center justify-center rounded-md text-fg-muted transition-colors duration-fast hover:bg-surface-muted hover:text-fg"
        >
          <ArrowLeftIcon className="h-4 w-4" />
        </button>
        <h1 className="min-w-0 flex-1 text-base font-semibold tracking-tight">Manage</h1>
        <Button variant="secondary" size="sm" onClick={onExit}>
          Done
        </Button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-5 py-6">
          <div className="mb-6">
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
          </div>

          <AsyncStates
            isLoading={isLoading}
            isError={isError}
            errorMessage={spaces.error?.message ?? rooms.error?.message}
            // A server admin always has the administration cards, so empty
            // spaces/rooms isn't an empty console.
            isEmpty={spaceItems.length === 0 && roomItems.length === 0 && !isAdmin}
            loadingLabel="Loading…"
            errorLabel="Couldn’t load your rooms and spaces"
            emptyLabel={
              needle ? "Nothing matches your search." : "You’re not managing any rooms or spaces."
            }
            className="py-6 text-sm"
          >
            {isAdmin && (
              <Group title="Server administration">
                <div className="grid gap-3 sm:grid-cols-3">
                  <AdminCard
                    icon={<UsersIcon className="h-5 w-5" />}
                    stat={countLabel(serverUsers.data?.length)}
                    name="Users"
                    desc="Every account on the homeserver — promote, reset, deactivate."
                    onClick={() => {
                      setSelected({ kind: "serverUsers", id: "__server_users__", name: "Users" });
                    }}
                  />
                  <AdminCard
                    icon={<BoardIcon className="h-5 w-5" />}
                    stat={countLabel(serverRooms.data?.length)}
                    name="All rooms"
                    desc="Every room server-wide, joined or not — oversee and destroy."
                    onClick={() => {
                      setSelected({
                        kind: "serverRooms",
                        id: "__server_rooms__",
                        name: "All rooms",
                      });
                    }}
                  />
                  {memberRooms.length > 0 && (
                    <AdminCard
                      icon={<UsersIcon className="h-5 w-5" />}
                      stat={peopleStat}
                      name="All members"
                      desc="People across the rooms you manage — roles, kick, ban."
                      onClick={() => {
                        setSelected({ kind: "members", id: "__members__", name: "All members" });
                      }}
                    />
                  )}
                </div>
              </Group>
            )}

            {/* Room managers who aren't server admins still get the people aggregate. */}
            {!isAdmin && memberRooms.length > 0 && (
              <Group title="Members">
                <div className="grid gap-3 sm:grid-cols-3">
                  <AdminCard
                    icon={<UsersIcon className="h-5 w-5" />}
                    stat={peopleStat}
                    name="All members"
                    desc="People across the rooms you manage — roles, kick, ban."
                    onClick={() => {
                      setSelected({ kind: "members", id: "__members__", name: "All members" });
                    }}
                  />
                </div>
              </Group>
            )}

            {spaceItems.length > 0 && (
              <Group
                title="Spaces"
                hint={String(spaceItems.length)}
                collapsed={spacesCollapsed && needle === ""}
                onToggleCollapse={() => {
                  setSpacesCollapsed((v) => !v);
                }}
              >
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {spaceItems.map((s) => (
                    <ObjectCard
                      key={s.id}
                      avatar={<MediaAvatar name={s.name} mxc={s.avatarMxc} size="sm" />}
                      name={s.name}
                      sub={s.childCount === 1 ? "1 room" : `${String(s.childCount)} rooms`}
                      onClick={() => {
                        setSelected({ kind: "space", id: s.id, name: s.name });
                      }}
                    />
                  ))}
                </div>
              </Group>
            )}

            {roomItems.length > 0 && (
              <Group
                title="Rooms"
                hint={String(roomItems.length)}
                collapsed={roomsCollapsed && needle === ""}
                onToggleCollapse={() => {
                  setRoomsCollapsed((v) => !v);
                }}
              >
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {roomItems.map((r) => (
                    <ObjectCard
                      key={r.id}
                      avatar={<MediaAvatar name={r.name} mxc={r.avatarMxc} size="sm" />}
                      name={r.name}
                      sub={memberCount(r.memberCount)}
                      encrypted={r.encryption.kind === "e2ee"}
                      onClick={() => {
                        setSelected({ kind: "room", id: r.id, name: r.name });
                      }}
                    />
                  ))}
                </div>
              </Group>
            )}
          </AsyncStates>
        </div>
      </div>
    </div>
  );
}

/** A full page IS the count, capped; `undefined` while the query is still loading. */
function countLabel(n: number | undefined): string | undefined {
  if (n === undefined) return undefined;
  return n >= ADMIN_LIST_LIMIT ? `${String(ADMIN_LIST_LIMIT)}+` : String(n);
}

/**
 * A titled block of the home. When `onToggleCollapse` is given, the heading is a
 * disclosure button (chevron on the LEFT, in the header) that folds the block —
 * so a long list collapses from the top, not by scrolling to its end.
 */
function Group({
  title,
  hint,
  collapsed = false,
  onToggleCollapse,
  children,
}: {
  title: string;
  hint?: string;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  children: ReactNode;
}) {
  const heading = "text-[11px] font-semibold uppercase tracking-[0.07em] text-fg-muted";
  return (
    <section aria-label={title} className="mb-7 last:mb-0">
      <div className="mb-3 flex items-center justify-between px-0.5">
        {onToggleCollapse ? (
          <h2 className={heading}>
            <button
              type="button"
              aria-expanded={!collapsed}
              onClick={onToggleCollapse}
              className="-mx-1 flex items-center gap-1.5 rounded px-1 py-0.5 transition-colors duration-fast hover:text-fg"
            >
              <ChevronRightIcon
                className={`h-3.5 w-3.5 transition-transform duration-fast ${collapsed ? "" : "rotate-90"}`}
              />
              {title}
            </button>
          </h2>
        ) : (
          <h2 className={heading}>{title}</h2>
        )}
        {hint !== undefined && <span className="text-[11px] text-fg-muted">{hint}</span>}
      </div>
      {!collapsed && children}
    </section>
  );
}

/** A server-administration destination: an icon, a headline count, and what it's for. */
function AdminCard({
  icon,
  stat,
  name,
  desc,
  onClick,
}: {
  icon: ReactNode;
  stat: string | undefined;
  name: string;
  desc: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex flex-col gap-2.5 rounded-md border border-border bg-surface p-4 text-left transition-[color,background-color,border-color,transform] duration-fast ease-out hover:border-border-strong hover:bg-surface-muted active:scale-[0.99]"
    >
      <span className="flex h-9 w-9 items-center justify-center rounded-md bg-primary/10 text-primary">
        {icon}
      </span>
      <span className="text-2xl font-bold leading-none tracking-tight tabular-nums">
        {stat ?? <span className="text-fg-muted">—</span>}
      </span>
      <span className="text-sm font-semibold">{name}</span>
      <span className="text-xs leading-snug text-fg-muted">{desc}</span>
    </button>
  );
}

/** A space or room to manage: avatar, name, a one-line stat, an optional lock, a chevron. */
function ObjectCard({
  avatar,
  name,
  sub,
  encrypted = false,
  onClick,
}: {
  avatar: ReactNode;
  name: string;
  sub: string;
  encrypted?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-3 rounded-md border border-border bg-surface px-3 py-2.5 text-left transition-[color,background-color,border-color,transform] duration-fast ease-out hover:border-border-strong hover:bg-surface-muted active:scale-[0.99]"
    >
      <span className="shrink-0">{avatar}</span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-sm font-medium">{name}</span>
        <span className="truncate text-xs text-fg-muted">{sub}</span>
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-2 text-fg-muted">
        {encrypted && (
          <span title="End-to-end encrypted">
            <LockIcon className="h-3.5 w-3.5" />
          </span>
        )}
        <ChevronRightIcon className="h-4 w-4" />
      </span>
    </button>
  );
}

/** A drilled-in section: back (to the home) + title + close (leave the console). */
function ManageDetail({
  title,
  onBack,
  onExit,
  action,
  children,
}: {
  title: string;
  onBack: () => void;
  onExit: () => void;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2.5">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to console"
          className="flex h-8 w-8 items-center justify-center rounded-md text-fg-muted transition-colors duration-fast hover:bg-surface-muted hover:text-fg"
        >
          <ArrowLeftIcon className="h-4 w-4" />
        </button>
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h2>
        {action}
        <button
          type="button"
          onClick={onExit}
          aria-label="Close"
          className="flex h-8 w-8 items-center justify-center rounded-md text-fg-muted transition-colors duration-fast hover:bg-surface-muted hover:text-fg"
        >
          <CloseIcon className="h-4 w-4" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="mx-auto w-full max-w-3xl">{children}</div>
      </div>
    </div>
  );
}
