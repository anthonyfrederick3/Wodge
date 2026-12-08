import { useState } from "react";
import type { MemberDTO, RoleLevel } from "@chat/contracts/dtos/admin";
import { useBanMember, useKickMember, useSetPowerLevel } from "../../hooks/rooms/useModeration";
import { ActionMenu, ActionMenuItem } from "../primitives/ActionMenu";
import { InlineConfirm } from "../primitives/InlineConfirm";

const ROLE_TARGETS: { label: string; level: number; role: RoleLevel }[] = [
  { label: "Make admin", level: 100, role: "admin" },
  { label: "Make moderator", level: 50, role: "moderator" },
  { label: "Make member", level: 0, role: "member" },
];

/**
 * Per-member moderation menu, rendered only for members the current user
 * outranks (see `RoomInfoPanel`'s gate). Role changes (via setPowerLevel) need
 * admin level and are limited to roles at or below the actor's own level; kick
 * and ban use an inline confirm so a misclick can't remove someone. The
 * homeserver is the final authority — an under-powered attempt surfaces as a
 * Forbidden error rather than being silently allowed.
 */
export function MemberActions({
  roomId,
  member,
  ownLevel,
}: {
  roomId: string;
  member: MemberDTO;
  ownLevel: number;
}) {
  const setPowerLevel = useSetPowerLevel();
  const kick = useKickMember();
  const ban = useBanMember();
  const [confirm, setConfirm] = useState<"kick" | "ban" | null>(null);
  const busy = kick.isPending || ban.isPending;

  if (confirm !== null) {
    const label = confirm === "kick" ? "Remove" : "Ban";
    return (
      <div className="flex items-center gap-1">
        <InlineConfirm
          question={`${label}?`}
          confirmLabel={label}
          busy={busy}
          onConfirm={() => {
            const vars = { roomId, userId: member.userId, reason: null };
            if (confirm === "kick") kick.mutate(vars);
            else ban.mutate(vars);
          }}
          onCancel={() => {
            setConfirm(null);
          }}
        />
      </div>
    );
  }

  // Role options that differ from the member's current role and don't exceed the
  // actor's own level. Only admins (>=100) manage roles.
  const roleTargets =
    ownLevel >= 100
      ? ROLE_TARGETS.filter((r) => r.role !== member.role && r.level <= ownLevel)
      : [];

  return (
    <ActionMenu label={`Manage ${member.displayName}`}>
      {roleTargets.map((r) => (
        <ActionMenuItem
          key={r.level}
          onSelect={() => {
            setPowerLevel.mutate({ roomId, userId: member.userId, level: r.level });
          }}
        >
          {r.label}
        </ActionMenuItem>
      ))}
      <ActionMenuItem
        danger
        onSelect={() => {
          setConfirm("kick");
        }}
      >
        Remove from room
      </ActionMenuItem>
      {/* Ban requires admin level — the data layer enforces 100, so a
          moderator (50) must not see an action it can't perform. */}
      {ownLevel >= 100 && (
        <ActionMenuItem
          danger
          onSelect={() => {
            setConfirm("ban");
          }}
        >
          Ban from room
        </ActionMenuItem>
      )}
    </ActionMenu>
  );
}
