import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useCreateRoom } from "./useCreateRoom";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useCreateRoom", () => {
  it("creates a room via dataLayer.createRoom and returns the new room", async () => {
    const room = { id: "!new:agency.gov", name: "Project X", isDm: false } as RoomDTO;
    const createRoom = vi.fn().mockResolvedValue(room);
    const { result } = renderHook(() => useCreateRoom(), { wrapper: wrapper({ createRoom }) });

    result.current.mutate({
      name: "Project X",
      visibility: "private",
      invite: ["@bob:agency.gov"],
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(createRoom).toHaveBeenCalledWith({
      name: "Project X",
      visibility: "private",
      invite: ["@bob:agency.gov"],
    });
    expect(result.current.data?.id).toBe("!new:agency.gov");
  });
});
