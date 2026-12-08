import { useState } from "react";
import { useMyUserId } from "../../hooks/auth/useSession";
import { useMembers, usePowerLevels } from "../../hooks/rooms/useMembers";
import { useInviteUser } from "../../hooks/rooms/useMembership";
import { canManageSpace, canModerate } from "../../lib/rbac";
import { AsyncStates } from "../primitives/AsyncStates";
import { Button } from "../primitives/Button";
import { InlineError } from "../primitives/InlineError";
import { Input } from "../primitives/Input";
import { MemberRow } from "./MemberRow";
import { excludeServiceAccounts, useServiceAccounts } from "./useServiceAccounts";

/**
 * The Manage-space "People" section: invite someone by id, and the member list
 * (highest power first) with a per-member manage menu (role / kick / ban) for
 * those the current user outranks — reusing `MemberActions`. The homeserver
 * enforces real power; this just gates the affordances.
 */
export function ManageSpaceMembers({ spaceId }: { spaceId: string }) {
  const members = useMembers(spaceId);
  const powerLevels = usePowerLevels(spaceId);
  const invite = useInviteUser(spaceId);
  const [userId, setUserId] = useState("");

  const ownLevel = powerLevels.data?.ownLevel ?? 0;
  const myUserId = useMyUserId();
  const canManage = canManageSpace(powerLevels.data);
  // Service accounts (jam relay, design gateway) can be members of a space, but
  // they are not people — kept out of the People list here exactly as they are
  // out of the room-info roster. The room-info panel's Services section is where
  // they are shown and removed; a space's member list stays humans-only.
  const serviceIds = useServiceAccounts();
  const list = excludeServiceAccounts([...(members.data ?? [])], serviceIds).sort(
    (a, b) => b.powerLevel - a.powerLevel,
  );
  const trimmed = userId.trim();

  return (
    <div className="flex flex-col gap-2">
      {/* Inviting is a manager-only action; non-managers see the list read-only. */}
      {canManage && (
        <>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!trimmed || invite.isPending) return;
              invite.mutate(trimmed, {
                onSuccess: () => {
                  setUserId("");
                },
              });
            }}
          >
            <Input
              value={userId}
              onChange={(e) => {
                setUserId(e.target.value);
              }}
              placeholder="Invite by user id (@user:server)"
              aria-label="Invite by user id"
              className="text-sm"
            />
            <Button type="submit" size="sm" disabled={!trimmed || invite.isPending}>
              {invite.isPending ? "Inviting…" : "Invite"}
            </Button>
          </form>
          {invite.isError && <InlineError>{invite.error.message}</InlineError>}
        </>
      )}

      <AsyncStates
        isLoading={members.isLoading}
        isError={members.isError}
        isEmpty={list.length === 0}
        loadingLabel="Loading members…"
        errorLabel="Couldn't load members"
        emptyLabel="No members yet."
      >
        <ul className="flex flex-col">
          {list.map((member) => (
            <li key={member.userId} className="flex items-center gap-2 px-1 py-1.5">
              <MemberRow
                member={member}
                roomId={spaceId}
                moderatable={canModerate(ownLevel, member, myUserId)}
                ownLevel={ownLevel}
              />
            </li>
          ))}
        </ul>
      </AsyncStates>
    </div>
  );
}
