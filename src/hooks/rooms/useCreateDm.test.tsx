import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useCreateDm } from "./useCreateDm";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

const DM: RoomDTO = {
  id: "!dm:agency.gov",
  name: "@bob:agency.gov",
  memberCount: 2,
  unread: { total: 0, highlight: 0, notification: 0 },
  isDm: true,
  isSpace: false,
  joinRule: "invite",
  encryption: { kind: "off" },
  powerLevel: 100,
  lastActivityTs: 1,
};

describe("useCreateDm", () => {
  it("calls dataLayer.createDm and returns the room", async () => {
    const createDm = vi.fn().mockResolvedValue(DM);
    const { result } = renderHook(() => useCreateDm(), { wrapper: wrapper({ createDm }) });
    result.current.mutate({ userId: "@bob:agency.gov" });
    await waitFor(() => {
      expect(result.current.data).toEqual(DM);
    });
    expect(createDm).toHaveBeenCalledWith("@bob:agency.gov");
  });
});
