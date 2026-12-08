import { useMutation } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";

/**
 * Set a room's (or space's) avatar by uploading an image. Bound to one room. No
 * optimistic patch — the data layer emits room.updated and the router refreshes.
 * Failures render inline, so the global toast is suppressed.
 */
export function useSetRoomAvatar(roomId: string) {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: (image: Blob): Promise<void> => dataLayer.setRoomAvatar(roomId, image),
  });
}
