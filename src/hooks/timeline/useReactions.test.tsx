import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useAddReaction, useRemoveReaction } from "./useReactions";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useReactions", () => {
  it("useAddReaction calls dataLayer.addReaction", async () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useAddReaction(), { wrapper: wrapper({ addReaction }) });
    result.current.mutate({ roomId: "!r:server", eventId: "$e", emoji: "👍" });
    await waitFor(() => {
      expect(addReaction).toHaveBeenCalledWith("!r:server", "$e", "👍");
    });
  });

  it("useRemoveReaction calls dataLayer.removeReaction", async () => {
    const removeReaction = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useRemoveReaction(), {
      wrapper: wrapper({ removeReaction }),
    });
    result.current.mutate({ roomId: "!r:server", eventId: "$e", emoji: "👍" });
    await waitFor(() => {
      expect(removeReaction).toHaveBeenCalledWith("!r:server", "$e", "👍");
    });
  });
});
