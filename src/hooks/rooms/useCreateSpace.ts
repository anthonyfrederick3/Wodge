import { useMutation } from "@tanstack/react-query";
import type { CreateSpaceInput, SpaceDTO } from "@chat/contracts/dtos/spaces";
import { useDataLayer } from "../../data/data-layer-context";

/**
 * Create a new Space. Returns the `SpaceDTO` so the caller can select it in the
 * rail. The data layer also gives the space a default channel named after it (a
 * place to chat) as part of `createSpace`. No optimistic patch — the data layer
 * emits room.updated and the central router refreshes the spaces list. The form
 * renders failures inline, so the global toast is suppressed.
 */
export function useCreateSpace() {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: (input: CreateSpaceInput): Promise<SpaceDTO> => dataLayer.createSpace(input),
  });
}
