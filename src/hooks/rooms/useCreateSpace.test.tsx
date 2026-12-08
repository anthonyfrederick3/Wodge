import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { SpaceDTO } from "@chat/contracts/dtos/spaces";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useCreateSpace } from "./useCreateSpace";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useCreateSpace", () => {
  it("creates a space via dataLayer.createSpace and returns the new space", async () => {
    const space = { id: "!s:agency.gov", name: "Field Office", childCount: 1 } as SpaceDTO;
    const createSpace = vi.fn().mockResolvedValue(space);
    const { result } = renderHook(() => useCreateSpace(), { wrapper: wrapper({ createSpace }) });

    result.current.mutate({
      name: "Field Office",
      visibility: "private",
      invite: ["@bob:agency.gov"],
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(createSpace).toHaveBeenCalledWith({
      name: "Field Office",
      visibility: "private",
      invite: ["@bob:agency.gov"],
    });
    expect(result.current.data?.id).toBe("!s:agency.gov");
  });
});
