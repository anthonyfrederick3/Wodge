import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { EventDTO, TimelineDTO } from "@chat/contracts/dtos/timeline";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS } from "../../lib/query";

interface ReactionVars {
  roomId: string;
  eventId: string;
  emoji: string;
}

/**
 * Toggle `emoji` on one event inside a cached events array (dossier demo 10:
 * the pop fires ON the click, not a sync round-trip later). Pure — returns the
 * patched array; the server echo remains the source of truth on refetch.
 */
function patchEvents(
  events: EventDTO[],
  vars: ReactionVars,
  ownUserId: string,
  add: boolean,
): EventDTO[] {
  return events.map((event) => {
    if (event.id !== vars.eventId) return event;
    const idx = event.reactions.findIndex((r) => r.emoji === vars.emoji);
    if (add) {
      const r = idx >= 0 ? event.reactions[idx] : undefined;
      if (r !== undefined) {
        if (r.reactedByMe) return event; // already counted — nothing to optimistically add
        const reactions = event.reactions.slice();
        reactions[idx] = {
          ...r,
          count: r.count + 1,
          reactedByMe: true,
          userIds: [...r.userIds, ownUserId],
        };
        return { ...event, reactions };
      }
      return {
        ...event,
        reactions: [
          ...event.reactions,
          { emoji: vars.emoji, count: 1, reactedByMe: true, userIds: [ownUserId] },
        ],
      };
    }
    if (idx < 0) return event;
    const r = event.reactions[idx];
    if (r === undefined) return event;
    // Only ever undo the current user's own reaction — a remove must never
    // decrement or delete a pill the caller hasn't reacted to (toggle already
    // gates on reactedByMe, but keep the patch honest on its own).
    if (!r.reactedByMe) return event;
    const reactions = event.reactions.slice();
    if (r.count <= 1) reactions.splice(idx, 1);
    else {
      reactions[idx] = {
        ...r,
        count: r.count - 1,
        reactedByMe: false,
        userIds: r.userIds.filter((id) => id !== ownUserId),
      };
    }
    return { ...event, reactions };
  });
}

/**
 * Shared optimistic-update lifecycle (demo 10): patch the timeline cache so
 * the pill pops instantly, roll back on error (the MutationCache still toasts),
 * then invalidate so the server echo reconciles. Mutation keys are
 * `["reaction", "add"]` / `["reaction", "remove"]`; the `["reaction"]` prefix
 * matches both via `useIsMutating` (partial key match) so a pill can disable
 * itself while either of its mutations is in flight.
 */
function useOptimisticReaction(add: boolean) {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ["reaction", add ? "add" : "remove"],
    mutationFn: ({ roomId, eventId, emoji }: ReactionVars) =>
      add
        ? dataLayer.addReaction(roomId, eventId, emoji)
        : dataLayer.removeReaction(roomId, eventId, emoji),
    onMutate: async (vars) => {
      await queryClient.cancelQueries({ queryKey: ["timeline", vars.roomId] });
      const snapshots = queryClient.getQueriesData<TimelineDTO>({
        queryKey: ["timeline", vars.roomId],
      });
      // Cache-read (not useSession): the patch applies synchronously, before
      // any session query would resolve. userIds isn't rendered; the id only
      // keeps the DTO honest for the echo that replaces it.
      const own = queryClient.getQueryData<SessionDTO | null>(QUERY_KEYS.session)?.userId ?? "";
      // No known identity → skip the optimistic write (it would stamp invalid
      // userIds and mis-filter a later removal); onSettled's invalidation still
      // reconciles from the server echo.
      if (own !== "") {
        queryClient.setQueriesData<TimelineDTO>({ queryKey: ["timeline", vars.roomId] }, (old) =>
          old ? { ...old, events: patchEvents(old.events, vars, own, add) } : old,
        );
      }
      return { snapshots };
    },
    // Restore the pre-mutation snapshot on failure (the MutationCache still
    // toasts). If a concurrent reaction patched the same timeline in between,
    // this restore drops that too — reconciled by the onSettled invalidation
    // below, the standard react-query optimistic contract.
    onError: (_err, _vars, context) => {
      for (const [key, data] of context?.snapshots ?? []) {
        queryClient.setQueryData(key, data);
      }
    },
    onSettled: (_data, _err, vars) => {
      void queryClient.invalidateQueries({ queryKey: ["timeline", vars.roomId] });
    },
  });
}

/** Add an emoji reaction — optimistic cache patch, echo reconciles on settle. */
export function useAddReaction() {
  return useOptimisticReaction(true);
}

/** Remove an emoji reaction. See `useAddReaction`. */
export function useRemoveReaction() {
  return useOptimisticReaction(false);
}
