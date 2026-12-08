import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useUpdateRoom } from "./useUpdateRoom";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useUpdateRoom", () => {
  it("forwards the patch to dataLayer.updateRoom for the bound room", async () => {
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useUpdateRoom("!r:agency.gov"), {
      wrapper: wrapper({ updateRoom }),
    });

    result.current.mutate({ name: "New", topic: "About", visibility: "public" });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(updateRoom).toHaveBeenCalledWith("!r:agency.gov", {
      name: "New",
      topic: "About",
      visibility: "public",
    });
  });
});
