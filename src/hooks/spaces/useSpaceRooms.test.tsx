import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useSpaceRooms } from "./useSpaceRooms";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useSpaceRooms", () => {
  it("reads getSpaceRooms for the given space", async () => {
    const getSpaceRooms = vi.fn().mockResolvedValue([]);
    const { result } = renderHook(() => useSpaceRooms("!space:agency.gov"), {
      wrapper: wrapper({ getSpaceRooms }),
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(getSpaceRooms).toHaveBeenCalledWith("!space:agency.gov");
  });
});
