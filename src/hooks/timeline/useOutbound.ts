import { useMutation } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";

interface OutboundVars {
  roomId: string;
  txnId: string;
}

/**
 * Resend a failed outbound message (identified by its `txnId`). No optimistic
 * patch — the data layer re-queues the existing local echo and the bridge emits
 * `timeline.event` (pending → sent), which the central router uses to refresh
 * the timeline page (house style, matching `useSendMessage`).
 *
 * Each failed bubble instantiates its own hook, so `.isPending` is already
 * scoped per-bubble — no shared mutation key is needed to keep one bubble's
 * Retry from disabling its siblings.
 */
export function useResendMessage() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationFn: ({ roomId, txnId }: OutboundVars) => dataLayer.resendMessage(roomId, txnId),
  });
}

/**
 * Discard a failed/unsent outbound message (by `txnId`). The data layer removes
 * the local echo and the bridge emits `timeline.event` for the removed event so
 * the timeline page refetches and the failed bubble disappears.
 */
export function useCancelMessage() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationFn: ({ roomId, txnId }: OutboundVars) => dataLayer.cancelMessage(roomId, txnId),
  });
}
