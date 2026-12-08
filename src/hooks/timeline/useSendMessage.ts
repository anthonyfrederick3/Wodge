import { useMutation } from "@tanstack/react-query";
import type { EventDTO, SendContentDTO } from "@chat/contracts/dtos/timeline";
import { useDataLayer } from "../../data/data-layer-context";

/**
 * Send a message to a room. Returns a TanStack mutation; callers spread
 * its `.mutate({ content })`, `.isPending`, `.error`, etc. into the
 * composer UI.
 *
 * No optimistic cache update here: the SDK adds a local echo
 * synchronously, the bridge forwards it as `timeline.event`, and the
 * central router invalidates `["timeline", roomId]`, which refetches.
 * That keeps the source of truth in the data layer and avoids a "wrong
 * echo persists after server ack" failure mode the optimistic pattern
 * is prone to.
 *
 * The txnId is generated here (one per call) so retries can plug into
 * the same id; the data layer uses it as the matrix-js-sdk
 * deduplication key.
 */
export function useSendMessage(roomId: string) {
  const dataLayer = useDataLayer();
  return useMutation<EventDTO, Error, { content: SendContentDTO }>({
    // The composer renders send failures inline (and failed echoes show a
    // bubble), so skip the global toast.
    meta: { suppressErrorToast: true },
    mutationFn: ({ content }) => {
      const txnId = newTxnId();
      return dataLayer.sendMessage(roomId, content, txnId);
    },
  });
}

/**
 * Build a transaction id. matrix-js-sdk uses this to dedupe retries
 * server-side. `crypto.randomUUID()` is available in every modern
 * browser; the prefix makes it greppable in server logs vs SDK-internal
 * ids.
 */
function newTxnId(): string {
  return `chat-${crypto.randomUUID()}`;
}
