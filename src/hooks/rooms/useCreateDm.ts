import { useMutation } from "@tanstack/react-query";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { useDataLayer } from "../../data/data-layer-context";

/**
 * Start (or reuse) a direct message with a user. Returns the `RoomDTO` so the
 * caller can navigate to it. No optimistic patch — the data layer emits
 * room.updated and the central router refreshes the room list.
 */
export function useCreateDm() {
  const dataLayer = useDataLayer();
  return useMutation({
    // NewDmForm renders createDm failures inline, so skip the global toast.
    meta: { suppressErrorToast: true },
    mutationFn: ({ userId }: { userId: string }): Promise<RoomDTO> => dataLayer.createDm(userId),
  });
}
