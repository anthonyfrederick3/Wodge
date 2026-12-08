import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { Page } from "@chat/contracts/dtos/page";
import type { SearchHitDTO, SearchQueryDTO } from "@chat/contracts/dtos/search";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useSearch } from "./useSearch";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

const ROOM_QUERY: SearchQueryDTO = {
  raw: "budget",
  scope: { kind: "room", id: "!r:agency.gov" },
  sort: "recent",
};

describe("useSearch", () => {
  it("runs the query via dataLayer.search", async () => {
    const page: Page<SearchHitDTO> = {
      items: [
        {
          eventId: "$1",
          roomId: "!r:agency.gov",
          roomName: "general",
          senderId: "@bob:agency.gov",
          senderDisplayName: "Bob",
          ts: 1,
          snippet: "the budget is set",
          msgType: "m.room.message",
          hasAttachment: false,
          encryptedNoKeys: false,
        },
      ],
    };
    const search = vi.fn().mockResolvedValue(page);
    const { result } = renderHook(() => useSearch(ROOM_QUERY), { wrapper: wrapper({ search }) });
    await waitFor(() => {
      expect(result.current.data?.items).toHaveLength(1);
    });
    expect(search).toHaveBeenCalledWith(ROOM_QUERY, null, 50);
  });

  it("stays idle for a null query (search box open but empty)", () => {
    const search = vi.fn();
    const { result } = renderHook(() => useSearch(null), { wrapper: wrapper({ search }) });
    expect(result.current.fetchStatus).toBe("idle");
    expect(search).not.toHaveBeenCalled();
  });

  it("stays idle for a blank term", () => {
    const search = vi.fn();
    const blank: SearchQueryDTO = { raw: "   ", scope: { kind: "global" }, sort: "recent" };
    const { result } = renderHook(() => useSearch(blank), { wrapper: wrapper({ search }) });
    expect(result.current.fetchStatus).toBe("idle");
    expect(search).not.toHaveBeenCalled();
  });
});
