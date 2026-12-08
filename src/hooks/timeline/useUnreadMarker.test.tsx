import { describe, it, expect, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { computeUnread, useUnreadMarker } from "./useUnreadMarker";

const ev = (id: string) => ({ id });

function mkEvent(id: string, roomId: string): EventDTO {
  return {
    id,
    roomId,
    senderId: "@x:hs",
    senderDisplayName: "X",
    ts: 1,
    content: { kind: "text", plain: "x" },
    reactions: [],
    status: "sent",
  };
}

function wrapper(getReadMarker: (roomId: string) => Promise<string | null>) {
  const qc = createQueryClient();
  const layer = { getReadMarker } as unknown as MatrixDataLayer;
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("computeUnread", () => {
  it("returns no unread when the marker is null (never read)", () => {
    expect(computeUnread([ev("$1"), ev("$2")], null)).toEqual({ firstUnreadId: null, count: 0 });
  });

  it("returns the first message after the marker and the count", () => {
    expect(computeUnread([ev("$1"), ev("$2"), ev("$3")], "$1")).toEqual({
      firstUnreadId: "$2",
      count: 2,
    });
  });

  it("returns no unread when the marker is the latest event", () => {
    expect(computeUnread([ev("$1"), ev("$2")], "$2")).toEqual({ firstUnreadId: null, count: 0 });
  });

  it("returns no unread when the marker isn't in the loaded window", () => {
    expect(computeUnread([ev("$5"), ev("$6")], "$1")).toEqual({ firstUnreadId: null, count: 0 });
  });
});

describe("useUnreadMarker", () => {
  it("snapshots against the current room's events, not the previous room's", async () => {
    // useTimeline keeps the previous room's data on switch (keepPreviousData),
    // so on entering B the events can briefly still be A's. The snapshot must
    // wait for B's own events rather than freezing against A's.
    const getReadMarker = vi.fn((roomId: string) =>
      Promise.resolve(roomId === "!a:hs" ? "$a1" : "$b1"),
    );
    const A = [mkEvent("$a1", "!a:hs"), mkEvent("$a2", "!a:hs")];
    const B = [mkEvent("$b1", "!b:hs"), mkEvent("$b2", "!b:hs"), mkEvent("$b3", "!b:hs")];

    const { result, rerender } = renderHook(
      ({ roomId, events }: { roomId: string; events: EventDTO[] }) =>
        useUnreadMarker(roomId, events, true),
      { wrapper: wrapper(getReadMarker), initialProps: { roomId: "!a:hs", events: A } },
    );

    // Room A: unread starts at $a2.
    await waitFor(() => {
      expect(result.current.firstUnreadId).toBe("$a2");
    });

    // Switch to B while the timeline still shows A's events. Let B's marker
    // resolve — the buggy path would snapshot B against A's stale events here.
    rerender({ roomId: "!b:hs", events: A });
    await waitFor(() => {
      expect(getReadMarker).toHaveBeenCalledWith("!b:hs");
    });
    await act(async () => {
      await Promise.resolve();
    });

    // B's events arrive: the snapshot reflects B, not the stale A backlog.
    rerender({ roomId: "!b:hs", events: B });
    await waitFor(() => {
      expect(result.current.firstUnreadId).toBe("$b2");
    });
    expect(result.current.unreadCount).toBe(2);
  });
});
