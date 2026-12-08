import { useMutation } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";

/**
 * Turn on E2EE for an existing room (one-way). Like `useUpdateRoom`, no optimistic
 * patch — the data layer emits `room.updated` and the central router refreshes the
 * room header/settings. The caller surfaces failures inline, so the global toast
 * is suppressed.
 */
export function useEnableRoomEncryption(roomId: string) {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: (): Promise<void> => dataLayer.enableRoomEncryption(roomId),
  });
}
