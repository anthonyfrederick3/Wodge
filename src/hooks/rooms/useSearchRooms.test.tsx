import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { PublicRoomDTO } from "@chat/contracts/dtos/rooms";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useSearchRooms } from "./useSearchRooms";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

const ROOM: PublicRoomDTO = { id: "!a:agency.gov", name: "Random", memberCount: 9 };

describe("useSearchRooms", () => {
  it("searches the directory and returns the result items", async () => {
    const searchPublicRooms = vi.fn().mockResolvedValue({ items: [ROOM] });
    const { result } = renderHook(() => useSearchRooms("random"), {
      wrapper: wrapper({ searchPublicRooms }),
    });
    await waitFor(() => {
      expect(result.current.data).toEqual([ROOM]);
    });
    expect(searchPublicRooms).toHaveBeenCalledWith("random", null, 30);
  });

  it("is disabled (no fetch) for an empty/whitespace query", () => {
    const searchPublicRooms = vi.fn();
    const { result } = renderHook(() => useSearchRooms("   "), {
      wrapper: wrapper({ searchPublicRooms }),
    });
    expect(searchPublicRooms).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe("idle");
  });
});
