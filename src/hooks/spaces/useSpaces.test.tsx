import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { SpaceDTO } from "@chat/contracts/dtos/spaces";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useSpaces } from "./useSpaces";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useSpaces", () => {
  it("reads the space list via dataLayer.listSpaces", async () => {
    const spaces: SpaceDTO[] = [
      { id: "!eng:agency.gov", name: "Engineering", childCount: 3, canManage: false },
    ];
    const listSpaces = vi.fn().mockResolvedValue(spaces);
    const { result } = renderHook(() => useSpaces(), { wrapper: wrapper({ listSpaces }) });
    await waitFor(() => {
      expect(result.current.data?.items).toHaveLength(1);
    });
    expect(listSpaces).toHaveBeenCalledWith();
    expect(result.current.data?.items[0]?.name).toBe("Engineering");
  });
});
