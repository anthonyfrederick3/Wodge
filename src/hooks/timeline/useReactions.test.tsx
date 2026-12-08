import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventDTO, TimelineDTO } from "@chat/contracts/dtos/timeline";
import { createQueryClient } from "../../lib/query";
import { resetToasts } from "../../lib/toast";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { useAddReaction, useRemoveReaction } from "./useReactions";

const ROOM = "!r:server";
const EVENT: EventDTO = {
  id: "$e",
  roomId: ROOM,
  senderId: "@bob:server",
  senderDisplayName: "Bob",
  ts: 1_700_000_000_000,
  content: { kind: "text", plain: "hi" },
  reactions: [{ emoji: "👍", count: 1, reactedByMe: false, userIds: ["@bob:server"] }],
  status: "sent",
};

const TIMELINE: TimelineDTO = { roomId: ROOM, events: [EVENT], prevCursor: null, nextCursor: null };

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

/** Wrapper with the seeded InMemory layer + the timeline cache primed. */
function seededWrapper() {
  const layer = new InMemoryDataLayer({
    session: {
      userId: "@alice:server",
      displayName: "Alice",
      serverUrl: "https://s",
      deviceId: "D1",
    },
    rooms: [
      {
        id: ROOM,
        name: "room",
        memberCount: 2,
        topic: "",
        unread: { total: 0, highlight: 0, notification: 0 },
        isDm: false,
        isSpace: false,
        encryption: { kind: "off" },
        powerLevel: 0,
        lastActivityTs: 1_700_000_000_000,
        joinRule: "public",
        historyVisibility: "shared",
        spaceIds: [],
      },
    ],
    timelines: { [ROOM]: [EVENT] },
  });
  const qc = createQueryClient();
  qc.setQueryData(["session"], {
    userId: "@alice:server",
    displayName: "Alice",
    serverUrl: "https://s",
    deviceId: "D1",
  });
  qc.setQueryData(["timeline", ROOM, 50], TIMELINE);
  const w = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
  return { layer, qc, w };
}

const cachedReactions = (qc: QueryClient) =>
  qc.getQueryData<TimelineDTO>(["timeline", ROOM, 50])?.events[0]?.reactions ?? [];

afterEach(() => {
  resetToasts();
});

describe("useReactions", () => {
  it("useAddReaction calls dataLayer.addReaction", async () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useAddReaction(), { wrapper: wrapper({ addReaction }) });
    result.current.mutate({ roomId: "!r:server", eventId: "$e", emoji: "👍" });
    await waitFor(() => {
      expect(addReaction).toHaveBeenCalledWith("!r:server", "$e", "👍");
    });
  });

  it("useRemoveReaction calls dataLayer.removeReaction", async () => {
    const removeReaction = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useRemoveReaction(), {
      wrapper: wrapper({ removeReaction }),
    });
    result.current.mutate({ roomId: "!r:server", eventId: "$e", emoji: "👍" });
    await waitFor(() => {
      expect(removeReaction).toHaveBeenCalledWith("!r:server", "$e", "👍");
    });
  });

  it("patches the cached timeline optimistically: the pill flips before the echo", async () => {
    const { qc, w } = seededWrapper();
    const { result } = renderHook(() => useAddReaction(), { wrapper: w });
    result.current.mutate({ roomId: ROOM, eventId: "$e", emoji: "👍" });
    // The optimistic patch lands in onMutate — no waiting for the layer.
    await waitFor(() => {
      expect(cachedReactions(qc)).toEqual([
        { emoji: "👍", count: 2, reactedByMe: true, userIds: ["@bob:server", "@alice:server"] },
      ]);
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
  });

  it("creates a new pill optimistically for an emoji nobody used yet", async () => {
    const { qc, w } = seededWrapper();
    const { result } = renderHook(() => useAddReaction(), { wrapper: w });
    result.current.mutate({ roomId: ROOM, eventId: "$e", emoji: "🎉" });
    await waitFor(() => {
      expect(cachedReactions(qc)).toContainEqual({
        emoji: "🎉",
        count: 1,
        reactedByMe: true,
        userIds: ["@alice:server"],
      });
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
  });

  it("rolls the patch back when the layer rejects", async () => {
    const { layer, qc, w } = seededWrapper();
    layer.addReaction = vi.fn().mockRejectedValue(new Error("nope"));
    const { result } = renderHook(() => useAddReaction(), { wrapper: w });
    result.current.mutate({ roomId: ROOM, eventId: "$e", emoji: "👍" });
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(cachedReactions(qc)).toEqual(TIMELINE.events[0]?.reactions);
  });

  it("removing the last reaction drops the pill from the cache", async () => {
    const { qc, w } = seededWrapper();
    const mine: TimelineDTO = {
      ...TIMELINE,
      events: [
        {
          ...EVENT,
          reactions: [{ emoji: "👍", count: 1, reactedByMe: true, userIds: ["@alice:server"] }],
        },
      ],
    };
    qc.setQueryData(["timeline", ROOM, 50], mine);
    const { result } = renderHook(() => useRemoveReaction(), { wrapper: w });
    result.current.mutate({ roomId: ROOM, eventId: "$e", emoji: "👍" });
    await waitFor(() => {
      expect(cachedReactions(qc)).toEqual([]);
    });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
  });
});
