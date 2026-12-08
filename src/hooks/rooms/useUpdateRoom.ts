import { useMutation } from "@tanstack/react-query";
import type { RoomSettingsPatch } from "@chat/contracts/dtos/rooms";
import { useDataLayer } from "../../data/data-layer-context";

/**
 * Edit a room's settings (name / topic / visibility). No optimistic patch — the
 * data layer emits room.updated and the central router refreshes the room list
 * and detail. The settings form renders failures inline, so the global toast is
 * suppressed.
 */
export function useUpdateRoom(roomId: string) {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: (patch: RoomSettingsPatch): Promise<void> => dataLayer.updateRoom(roomId, patch),
  });
}
