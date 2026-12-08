import { useMutation } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";

/**
 * Add a room to a space (or update its `suggested` flag — re-adding is an
 * update). Bound to one space. No optimistic patch: the data layer emits
 * room.updated on the space, refreshing its tree. The dialog renders failures
 * inline, so the global toast is suppressed.
 */
export function useAddRoomToSpace(spaceId: string) {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: ({ roomId, suggested }: { roomId: string; suggested: boolean }): Promise<void> =>
      dataLayer.addRoomToSpace(spaceId, roomId, suggested),
  });
}

/** Remove a room from a space. Bound to one space. See {@link useAddRoomToSpace}. */
export function useRemoveRoomFromSpace(spaceId: string) {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: (roomId: string): Promise<void> => dataLayer.removeRoomFromSpace(spaceId, roomId),
  });
}
