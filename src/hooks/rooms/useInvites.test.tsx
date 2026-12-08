import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { RoomInviteDTO } from "@chat/contracts/dtos/rooms";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useInvites } from "./useInvites";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useInvites", () => {
  it("reads pending invites via dataLayer.listInvites", async () => {
    const invites: RoomInviteDTO[] = [
      { roomId: "!inv:agency.gov", name: "Project X", isDm: false, inviterId: "@admin:agency.gov" },
    ];
    const listInvites = vi.fn().mockResolvedValue(invites);
    const { result } = renderHook(() => useInvites(), { wrapper: wrapper({ listInvites }) });
    await waitFor(() => {
      expect(result.current.data).toHaveLength(1);
    });
    expect(listInvites).toHaveBeenCalledOnce();
    expect(result.current.data?.[0]?.name).toBe("Project X");
  });
});
