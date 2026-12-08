import { describe, it, expect } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createQueryClient, installDataLayerEventHandlers } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { useTyping, useSendTyping } from "./useTyping";

const ROOM = "!r:agency.gov";

function room(id: string): RoomDetailDTO {
  return {
    id,
    name: "Room",
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
    joinRule: "public",
    historyVisibility: "shared",
    spaceIds: [],
  };
}

/**
 * A signed-in InMemory layer with the room seeded and the REAL central router
 * installed, so `simulateTyping` drives the hook through the same
 * typing.changed → invalidate → getTyping path the app uses.
 */
function harness() {
  const queryClient = createQueryClient();
  const layer = new InMemoryDataLayer({
    session: {
      userId: "@alice:agency.gov",
      displayName: "Alice",
      serverUrl: "https://chat.agency.gov",
      deviceId: "DEV1",
    },
    rooms: [room(ROOM)],
  });
  installDataLayerEventHandlers(layer, queryClient);
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <DataLayerProvider dataLayer={layer}>{children}</DataLayerProvider>
      </QueryClientProvider>
    );
  }
  return { Wrapper, layer };
}

describe("useTyping", () => {
  it("is empty before any typing is observed", async () => {
    const { Wrapper } = harness();
    const { result } = renderHook(() => useTyping(ROOM), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current).toEqual({ userIds: [], updatedTs: 0 });
    });
  });

  it("reflects a simulated typing change via the central router", async () => {
    const { Wrapper, layer } = harness();
    const { result } = renderHook(() => useTyping(ROOM), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.userIds).toEqual([]);
    });

    act(() => {
      layer.simulateTyping(ROOM, ["@bob:agency.gov"]);
    });
    await waitFor(() => {
      expect(result.current.userIds).toEqual(["@bob:agency.gov"]);
    });
    expect(result.current.updatedTs).toBeGreaterThan(0);

    // REPLACE semantics reach the hook too.
    act(() => {
      layer.simulateTyping(ROOM, []);
    });
    await waitFor(() => {
      expect(result.current.userIds).toEqual([]);
    });
  });

  it("stays empty and disabled for a null room", () => {
    const { Wrapper } = harness();
    const { result } = renderHook(() => useTyping(null), { wrapper: Wrapper });
    expect(result.current).toEqual({ userIds: [], updatedTs: 0 });
  });
});

describe("useSendTyping", () => {
  it("forwards the typing flag to the data layer", async () => {
    const { Wrapper, layer } = harness();
    const { result } = renderHook(() => useSendTyping(ROOM), { wrapper: Wrapper });

    result.current.mutate(true);
    await waitFor(() => {
      expect(layer.typingCalls).toEqual([{ roomId: ROOM, typing: true }]);
    });

    result.current.mutate(false);
    await waitFor(() => {
      expect(layer.typingCalls).toEqual([
        { roomId: ROOM, typing: true },
        { roomId: ROOM, typing: false },
      ]);
    });
  });

  it("is a no-op for a null room", async () => {
    const { Wrapper, layer } = harness();
    const { result } = renderHook(() => useSendTyping(null), { wrapper: Wrapper });
    result.current.mutate(true);
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(layer.typingCalls).toEqual([]);
  });
});
