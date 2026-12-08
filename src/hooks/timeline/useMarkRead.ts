import { useMutation } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";
import { usePrivacySettings } from "../usePrivacySettings";

interface MarkReadVars {
  roomId: string;
  eventId: string;
}

/**
 * Send a read receipt up to `eventId`. No optimistic patch — the data layer
 * (Web) posts the receipt and the SDK's Receipt event flows back through the
 * bridge as `room.updated`, clearing the unread badge; InMemory emits the same
 * event directly. House style, matching the other mutation hooks.
 *
 * The "Send private read receipts" privacy setting switches the receipt kind
 * to `m.read.private` — only the sender sees exactly what they've read.
 */
export function useMarkRead() {
  const dataLayer = useDataLayer();
  const { privateReadReceipts } = usePrivacySettings();
  return useMutation({
    // Fired automatically on view; a failed read receipt must not toast (it
    // would spam on every room open / new message and the user didn't initiate it).
    meta: { suppressErrorToast: true },
    mutationFn: ({ roomId, eventId }: MarkReadVars) =>
      dataLayer.markRead(roomId, eventId, {
        receiptType: privateReadReceipts ? "read.private" : "read",
      }),
  });
}
