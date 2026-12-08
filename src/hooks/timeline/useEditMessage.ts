import { useMutation } from "@tanstack/react-query";
import type { SendContentDTO } from "@chat/contracts/dtos/timeline";
import { useDataLayer } from "../../data/data-layer-context";

interface EditVars {
  roomId: string;
  eventId: string;
  content: SendContentDTO;
}

/**
 * Edit a message. No optimistic cache patch — the SDK bridge emits
 * `timeline.edit` and the central router invalidates the timeline page (house
 * style, matching `useSendMessage`/`useReactions`). The data layer aggregates
 * the edit onto the original; the refetch reflects it.
 */
export function useEditMessage() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationKey: ["edit"],
    // The composer renders edit failures inline, so skip the global toast.
    meta: { suppressErrorToast: true },
    mutationFn: ({ roomId, eventId, content }: EditVars) =>
      dataLayer.editMessage(roomId, eventId, content),
  });
}
