import { afterEach, describe, it, expect, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import type { QueryClient } from "@tanstack/react-query";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { QUERY_KEYS } from "../../lib/query";
import { renderWithProviders } from "../../test-utils/render";
import { TypingIndicator } from "./TypingIndicator";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const ROOM: RoomDetailDTO = {
  id: "!general:agency.gov",
  name: "general",
  memberCount: 5,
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
};

function buildLayer(): InMemoryDataLayer {
  return new InMemoryDataLayer({
    session: SESSION,
    rooms: [ROOM],
    timelines: { [ROOM.id]: [] },
    members: {
      [ROOM.id]: [
        {
          userId: "@alice:agency.gov",
          displayName: "Alice",
          powerLevel: 100,
          role: "admin",
          presence: "online",
        },
        {
          userId: "@bob:agency.gov",
          displayName: "Bob",
          powerLevel: 0,
          role: "member",
          presence: "online",
        },
        {
          userId: "@carol:agency.gov",
          displayName: "Carol",
          powerLevel: 0,
          role: "member",
          presence: "online",
        },
        {
          userId: "@dave:agency.gov",
          displayName: "Dave",
          powerLevel: 0,
          role: "member",
          presence: "offline",
        },
        {
          userId: "@erin:agency.gov",
          displayName: "Erin",
          powerLevel: 0,
          role: "member",
          presence: "offline",
        },
      ],
    },
  });
}

function msg(id: string, senderId: string): EventDTO {
  return {
    id,
    roomId: ROOM.id,
    senderId,
    senderDisplayName: senderId,
    ts: 1_700_000_000_000,
    content: { kind: "text", plain: "hello" },
    reactions: [],
    status: "sent",
  };
}

function renderIndicator(events: EventDTO[], layer: InMemoryDataLayer) {
  return renderWithProviders(
    <TypingIndicator roomId={ROOM.id} events={events} ownUserId={SESSION.userId} />,
    { dataLayer: layer },
  );
}

/**
 * Flush the query refetch after simulateTyping under FAKE timers: microtasks
 * plus the 0ms timers React Query queues observer notifications on.
 */
async function flush(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

/**
 * Wait for the typing query's INITIAL fetch to resolve. simulateTyping must
 * not fire while it's in flight: invalidating an in-flight query dedupes the
 * refetch onto the stale in-flight promise, and the first simulated set would
 * be lost (same race the wave-1 hook tests avoid by awaiting the empty state).
 */
async function settleTyping(queryClient: QueryClient): Promise<void> {
  await waitFor(() => {
    expect(queryClient.getQueryState(QUERY_KEYS.typing(ROOM.id))?.fetchStatus).toBe("idle");
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TypingIndicator", () => {
  it("reserves its height whether or not anyone is typing", () => {
    renderIndicator([], buildLayer());
    expect(screen.getByRole("status")).toHaveClass("min-h-[30px]");
  });

  it("names a single typer: 'Bob is typing…'", async () => {
    const layer = buildLayer();
    const { queryClient } = renderIndicator([], layer);
    await settleTyping(queryClient);
    act(() => {
      layer.simulateTyping(ROOM.id, ["@bob:agency.gov"]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");
    });
  });

  it("joins two typers with 'and'", async () => {
    const layer = buildLayer();
    const { queryClient } = renderIndicator([], layer);
    await settleTyping(queryClient);
    act(() => {
      layer.simulateTyping(ROOM.id, ["@bob:agency.gov", "@carol:agency.gov"]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Bob and Carol are typing…");
    });
  });

  it("caps displayed names at 2 with '+N' for the rest", async () => {
    const layer = buildLayer();
    const { queryClient } = renderIndicator([], layer);
    await settleTyping(queryClient);
    act(() => {
      layer.simulateTyping(ROOM.id, [
        "@bob:agency.gov",
        "@carol:agency.gov",
        "@dave:agency.gov",
        "@erin:agency.gov",
      ]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Bob, Carol +2 are typing…");
    });
  });

  it("filters the current user out of the typer list", async () => {
    const layer = buildLayer();
    const { queryClient } = renderIndicator([], layer);
    await settleTyping(queryClient);
    act(() => {
      layer.simulateTyping(ROOM.id, [SESSION.userId, "@bob:agency.gov"]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");
    });
    expect(screen.getByRole("status")).not.toHaveTextContent("Alice");
  });

  it("falls back to the user-id localpart when the member list has no name", async () => {
    const layer = buildLayer();
    const { queryClient } = renderIndicator([], layer);
    await settleTyping(queryClient);
    act(() => {
      layer.simulateTyping(ROOM.id, ["@mallory:agency.gov"]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("mallory is typing…");
    });
  });

  it("renders three bouncing dots that are hidden under reduced motion", async () => {
    const layer = buildLayer();
    const { container, queryClient } = renderIndicator([], layer);
    await settleTyping(queryClient);
    act(() => {
      layer.simulateTyping(ROOM.id, ["@bob:agency.gov"]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");
    });
    const dots = container.querySelectorAll(".animate-typing-dot");
    expect(dots).toHaveLength(3);
    // The words are the indicator; the dots are garnish and drop away under RM
    // (the global RM guard would freeze them mid-bounce, which reads broken).
    expect(dots[0]?.parentElement).toHaveClass("motion-reduce:hidden");
  });

  it("lingers 5s after typing stops (delayed-stop), then clears", async () => {
    const layer = buildLayer();
    const { queryClient } = renderIndicator([], layer);
    await settleTyping(queryClient);
    act(() => {
      layer.simulateTyping(ROOM.id, ["@bob:agency.gov"]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");
    });

    // Fake clock only from here — the delayed-stop timer is what it controls.
    vi.useFakeTimers();
    // Typing stops: the line stays up…
    act(() => {
      layer.simulateTyping(ROOM.id, []);
    });
    await flush();
    expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");
    await act(async () => {
      vi.advanceTimersByTime(4999);
      await Promise.resolve();
    });
    expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");

    // …and only the delayed-stop timer retiring (plus the fade-out lag) clears it.
    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("clears immediately when a message from the just-typing user arrives during the linger", async () => {
    const layer = buildLayer();
    const { queryClient, rerender } = renderIndicator([], layer);
    await settleTyping(queryClient);
    act(() => {
      layer.simulateTyping(ROOM.id, ["@bob:agency.gov"]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");
    });
    vi.useFakeTimers();
    act(() => {
      layer.simulateTyping(ROOM.id, []);
    });
    await flush();
    expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");

    // Bob's message lands 1s into the 5s linger: the line goes with it (plus
    // the fade-out lag) — far ahead of the delayed-stop timer.
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    rerender(
      <TypingIndicator
        roomId={ROOM.id}
        events={[msg("$m1", "@bob:agency.gov")]}
        ownUserId={SESSION.userId}
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("clears when the typer's message and their typing-stop land in the same sync (timestamp race)", async () => {
    const layer = buildLayer();
    const { queryClient, rerender } = renderIndicator([], layer);
    await settleTyping(queryClient);
    act(() => {
      layer.simulateTyping(ROOM.id, ["@bob:agency.gov"]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");
    });
    vi.useFakeTimers();
    // Same sync: Bob's message is ALREADY in the timeline window when typing
    // stops — the stop baselines past it (length check can't see it), so the
    // timestamp fallback must abort. fresh ts ≈ armedAt (fake clock = now).
    const fresh = { ...msg("$m1", "@bob:agency.gov"), ts: Date.now() };
    rerender(<TypingIndicator roomId={ROOM.id} events={[fresh]} ownUserId={SESSION.userId} />);
    act(() => {
      layer.simulateTyping(ROOM.id, []);
    });
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("does NOT abort the linger for a message from someone who wasn't typing", async () => {
    const layer = buildLayer();
    const { queryClient, rerender } = renderIndicator([], layer);
    await settleTyping(queryClient);
    act(() => {
      layer.simulateTyping(ROOM.id, ["@bob:agency.gov"]);
    });
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");
    });
    vi.useFakeTimers();
    act(() => {
      layer.simulateTyping(ROOM.id, []);
    });
    await flush();

    rerender(
      <TypingIndicator
        roomId={ROOM.id}
        events={[msg("$m2", "@carol:agency.gov")]}
        ownUserId={SESSION.userId}
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");
  });
});
