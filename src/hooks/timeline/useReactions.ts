import { useMutation } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";

interface ReactionVars {
  roomId: string;
  eventId: string;
  emoji: string;
}

/**
 * Add an emoji reaction. No optimistic cache patch — the SDK bridge emits
 * `timeline.reaction` and the central router invalidates the timeline page
 * (house style, matching `useSendMessage`).
 *
 * Mutation keys are `["reaction", "add"]` / `["reaction", "remove"]`. The
 * `["reaction"]` prefix matches both via `useIsMutating` (partial key match) so
 * a pill can disable itself while either of its mutations is in flight; the
 * `"add"` segment lets the bubble disable the add-picker while an add for that
 * message is pending (preventing a duplicate send before the echo lands).
 */
export function useAddReaction() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationKey: ["reaction", "add"],
    mutationFn: ({ roomId, eventId, emoji }: ReactionVars) =>
      dataLayer.addReaction(roomId, eventId, emoji),
  });
}

/** Remove an emoji reaction. See `useAddReaction` for the no-optimistic note. */
export function useRemoveReaction() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationKey: ["reaction", "remove"],
    mutationFn: ({ roomId, eventId, emoji }: ReactionVars) =>
      dataLayer.removeReaction(roomId, eventId, emoji),
  });
}
