import { describe, it, expect } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { createQueryClient } from "../../lib/query";
import { useRooms } from "./useRooms";

const SESSION = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function room(id: string, name: string): RoomDetailDTO {
  return {
    id,
    name,
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
    joinRule: "invite",
    historyVisibility: "shared",
    spaceIds: [],
  };
}

function harness(rooms: RoomDetailDTO[]) {
  const dataLayer = new InMemoryDataLayer({ session: SESSION, rooms });
  const queryClient = createQueryClient();
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <DataLayerProvider dataLayer={dataLayer}>{children}</DataLayerProvider>
      </QueryClientProvider>
    );
  }
  return { Wrapper };
}

describe("useRooms", () => {
  it("returns EVERY room, not just the first page (a user in many rooms sees them all)", async () => {
    // 450 rooms — well past PAGE_SIZE (200) so it must drain multiple pages.
    const rooms = Array.from({ length: 450 }, (_, i) =>
      room(`!room${String(i)}:agency.gov`, `Room ${String(i)}`),
    );
    const { Wrapper } = harness(rooms);
    const { result } = renderHook(() => useRooms({ isDm: false }), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(result.current.data?.items).toHaveLength(450);
  });
});
