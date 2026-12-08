import { useMutation } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";

interface PowerLevelVars {
  roomId: string;
  userId: string;
  level: number;
}

interface MembershipVars {
  roomId: string;
  userId: string;
  reason: string | null;
}

/**
 * Set a member's power level (role). No optimistic patch — the homeserver
 * authorizes and the resulting m.room.power_levels change flows through the
 * bridge as room.updated, refreshing the member panel (house style). The web
 * layer surfaces an under-powered attempt as a Forbidden error.
 */
export function useSetPowerLevel() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationFn: ({ roomId, userId, level }: PowerLevelVars) =>
      dataLayer.setPowerLevel(roomId, userId, level),
  });
}

/**
 * Set the level required to invite into a room (`m.room.power_levels.invite`).
 * Room-scoped rather than member-scoped — the policy belongs to the room, not to
 * anyone in it. Failures render inline next to the control, so the global toast
 * is suppressed.
 *
 * No cache patch. Writing the accepted level into the power-level query looked
 * attractive — `sendStateEvent` does not touch the SDK's local room state, so
 * the row keeps showing the old policy until sync lands — but it can only be
 * done by cancelling the in-flight refetch, and a refetch cannot be judged
 * stale or fresh from here: cancel one carrying ANOTHER admin's newer policy
 * and this mutation's value overwrites theirs. The row stays on what the room
 * actually reports; `WhoCanInvite` says the change is still settling instead of
 * showing a value the room has not confirmed.
 */
export function useSetInvitePowerLevel(roomId: string) {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: (level: number) => dataLayer.setInvitePowerLevel(roomId, level),
  });
}

/** Remove (kick) a member from a room. */
export function useKickMember() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationFn: ({ roomId, userId, reason }: MembershipVars) =>
      dataLayer.kickMember(roomId, userId, reason),
  });
}

/** Ban a member from a room. */
export function useBanMember() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationFn: ({ roomId, userId, reason }: MembershipVars) =>
      dataLayer.banMember(roomId, userId, reason),
  });
}

/** Unban a previously-banned user. Refreshes the banned list via room.updated. */
export function useUnbanMember() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationFn: ({ roomId, userId }: { roomId: string; userId: string }) =>
      dataLayer.unbanMember(roomId, userId),
  });
}
