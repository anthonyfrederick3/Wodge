import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useAddRoomToSpace, useRemoveRoomFromSpace } from "./useSpaceChildren";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useSpaceChildren", () => {
  it("useAddRoomToSpace forwards spaceId + roomId + suggested", async () => {
    const addRoomToSpace = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useAddRoomToSpace("!space:agency.gov"), {
      wrapper: wrapper({ addRoomToSpace }),
    });

    result.current.mutate({ roomId: "!room:agency.gov", suggested: true });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(addRoomToSpace).toHaveBeenCalledWith("!space:agency.gov", "!room:agency.gov", true);
  });

  it("useRemoveRoomFromSpace forwards spaceId + roomId", async () => {
    const removeRoomFromSpace = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useRemoveRoomFromSpace("!space:agency.gov"), {
      wrapper: wrapper({ removeRoomFromSpace }),
    });

    result.current.mutate("!room:agency.gov");

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(removeRoomFromSpace).toHaveBeenCalledWith("!space:agency.gov", "!room:agency.gov");
  });
});
