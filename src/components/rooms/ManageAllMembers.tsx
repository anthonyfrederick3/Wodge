import { useMemo, useState } from "react";
import { useMyUserId } from "../../hooks/auth/useSession";
import { useAllMembers, type AggregatedMember } from "../../hooks/rooms/useAllMembers";
import { canModerate } from "../../lib/rbac";
import { Badge } from "../primitives/Badge";
import { FilterableList } from "../primitives/FilterableList";
import { ChevronRightIcon } from "../primitives/icons";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { MemberActions } from "./MemberActions";
import { excludeServiceAccounts, useServiceAccounts } from "./useServiceAccounts";

/**
 * The manage console's "All members" view (M8): every person across the rooms
 * and spaces the viewer manages, grouped by user, with each membership listed
 * as its own row — role changes / kick / ban act on ONE room at a time via the
 * existing `MemberActions`, because power levels are per room (there is no
 * org-wide "role" to write). The homeserver stays the authority; `canModerate`
 * only gates the affordance per membership, exactly like the per-room panels.
 *
 * This is deliberately the non-server-admin M8 scope: it aggregates what the
 * viewer's own token and power levels already allow. Server-level user admin
 * (Synapse Admin API) is a later slice, gated on the roadmap's auth decision.
 */
export function ManageAllMembers({ rooms }: { rooms: { id: string; name: string }[] }) {
  const { members, isLoading, isError } = useAllMembers(rooms);
  const myUserId = useMyUserId();
  // Aggregated across every manageable room, a service account would otherwise
  // appear here as a person in "N rooms" — the same miscount the per-room roster
  // avoids. Dropped from the aggregate for the same reason: it is not a person.
  // Memoised on the (stable) service set so the filter isn't a per-render scan.
  const serviceIds = useServiceAccounts();
  const people = useMemo(() => excludeServiceAccounts(members, serviceIds), [members, serviceIds]);

  return (
    <FilterableList
      items={people}
      isLoading={isLoading}
      isError={isError}
      matches={(person, needle) =>
        person.displayName.toLowerCase().includes(needle) ||
        person.userId.toLowerCase().includes(needle)
      }
      getKey={(person) => person.userId}
      filterLabel="Filter people"
      filterPlaceholder="Filter people…"
      loadingLabel="Loading members…"
      errorLabel="Couldn’t load members"
      emptyLabel="No members in the rooms you manage."
      noMatchLabel="No one matches."
      listGapClassName="gap-3"
      renderRow={(person) => <MemberRow person={person} myUserId={myUserId} />}
    />
  );
}

/**
 * One person's row: header (avatar / name / room count) that toggles their per-room memberships.
 * COLLAPSED by default — someone in hundreds of rooms would otherwise bury the rest of the list and
 * force admins to scroll past every membership. The room count stays visible as the at-a-glance
 * summary; expand only when you need to act on a specific membership.
 */
function MemberRow({ person, myUserId }: { person: AggregatedMember; myUserId: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const count = person.memberships.length;
  return (
    <>
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={`${expanded ? "Collapse" : "Expand"} ${person.displayName}'s rooms`}
        onClick={() => {
          setExpanded((v) => !v);
        }}
        className="flex w-full items-center gap-2 text-left"
      >
        <ChevronRightIcon
          className={`h-3.5 w-3.5 shrink-0 text-fg-muted transition-transform duration-fast ${
            expanded ? "rotate-90" : ""
          }`}
        />
        <MediaAvatar name={person.displayName} mxc={person.avatarMxc} size="sm" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{person.displayName}</p>
          <p className="truncate text-xs text-fg-muted">{person.userId}</p>
        </div>
        <Badge>{count === 1 ? "1 room" : `${String(count)} rooms`}</Badge>
      </button>
      {expanded && (
        <ul className="mt-2 flex flex-col">
          {person.memberships.map((entry) => (
            <li
              key={entry.roomId}
              className="flex items-center gap-2 border-t border-border/60 px-1 py-1.5"
            >
              <span className="min-w-0 flex-1 truncate text-sm text-fg-muted">
                {entry.roomName}
              </span>
              <Badge>{entry.member.role}</Badge>
              {canModerate(entry.ownLevel, entry.member, myUserId) && (
                <MemberActions
                  roomId={entry.roomId}
                  member={entry.member}
                  ownLevel={entry.ownLevel}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
