import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useDms } from "./useDms";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

function dm(id: string, name: string): RoomDTO {
  return {
    id,
    name,
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: true,
    isSpace: false,
    joinRule: "invite",
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
  };
}

describe("useDms", () => {
  it("reads the DM list via dataLayer.listDms", async () => {
    const dms: RoomDTO[] = [dm("!d:agency.gov", "Bob")];
    const listDms = vi.fn().mockResolvedValue(dms);
    const { result } = renderHook(() => useDms(), { wrapper: wrapper({ listDms }) });
    await waitFor(() => {
      expect(result.current.data?.items).toHaveLength(1);
    });
    expect(listDms).toHaveBeenCalledWith();
    expect(result.current.data?.items[0]?.name).toBe("Bob");
  });
});
