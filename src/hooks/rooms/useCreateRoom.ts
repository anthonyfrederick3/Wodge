import { useMutation } from "@tanstack/react-query";
import type { CreateRoomInput, RoomDTO } from "@chat/contracts/dtos/rooms";
import { useDataLayer } from "../../data/data-layer-context";

/**
 * Create a new room. Returns the `RoomDTO` so the caller can navigate to it. No
 * optimistic patch — the data layer emits room.updated and the central router
 * refreshes the room list.
 */
export function useCreateRoom() {
  const dataLayer = useDataLayer();
  return useMutation({
    // NewRoomForm renders failures inline, so skip the global toast.
    meta: { suppressErrorToast: true },
    mutationFn: (input: CreateRoomInput): Promise<RoomDTO> => dataLayer.createRoom(input),
  });
}
