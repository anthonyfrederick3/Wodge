import { describe, it, expect } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MemberDTO } from "@chat/contracts/dtos/admin";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { InMemoryDataLayer, type InMemoryDataLayerSeed } from "../../data/in-memory-data-layer";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { createQueryClient } from "../../lib/query";
import { useAllMembers } from "./useAllMembers";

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
    powerLevel: 100,
    lastActivityTs: 1,
    joinRule: "public",
    historyVisibility: "shared",
    spaceIds: [],
  };
}

function member(userId: string, displayName: string, powerLevel = 0): MemberDTO {
  return {
    userId,
    displayName,
    powerLevel,
    role: powerLevel >= 100 ? "admin" : powerLevel >= 50 ? "moderator" : "member",
    presence: "offline",
  };
}

function harness(seed: InMemoryDataLayerSeed) {
  const dataLayer = new InMemoryDataLayer({ session: SESSION, ...seed });
  const queryClient = createQueryClient();
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <DataLayerProvider dataLayer={dataLayer}>{children}</DataLayerProvider>
      </QueryClientProvider>
    );
  }
  return { dataLayer, Wrapper };
}

const ROOMS = [
  { id: "!ops:agency.gov", name: "Ops" },
  { id: "!hr:agency.gov", name: "HR" },
];

describe("useAllMembers", () => {
  it("groups memberships by user across rooms, with each room's ownLevel", async () => {
    const { Wrapper } = harness({
      rooms: [room("!ops:agency.gov", "Ops"), room("!hr:agency.gov", "HR")],
      members: {
        "!ops:agency.gov": [
          member("@alice:agency.gov", "Alice", 50),
          member("@me:agency.gov", "Me", 100),
        ],
        "!hr:agency.gov": [member("@alice:agency.gov", "Alice"), member("@bob:agency.gov", "Bob")],
      },
      powerLevels: {
        "!ops:agency.gov": {
          defaultUserLevel: 0,
          events: {},
          users: { [SESSION.userId]: 100 },
          redact: 50,
          invite: 0,
          stateDefault: 50,
          ownLevel: 100,
        },
        "!hr:agency.gov": {
          defaultUserLevel: 0,
          events: {},
          users: { [SESSION.userId]: 50 },
          redact: 50,
          invite: 0,
          stateDefault: 50,
          ownLevel: 50,
        },
      },
    });
    const { result } = renderHook(() => useAllMembers(ROOMS), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    const alice = result.current.members.find((m) => m.userId === "@alice:agency.gov");
    expect(alice?.memberships.map((e) => e.roomName).sort()).toEqual(["HR", "Ops"]);
    // ownLevel is per room — the caller gates moderation per membership.
    expect(alice?.memberships.find((e) => e.roomId === "!ops:agency.gov")?.ownLevel).toBe(100);
    expect(alice?.memberships.find((e) => e.roomId === "!hr:agency.gov")?.ownLevel).toBe(50);

    // Sorted by display name; single-room members carry just their room.
    expect(result.current.members.map((m) => m.displayName)).toEqual(["Alice", "Bob", "Me"]);
    const bob = result.current.members.find((m) => m.userId === "@bob:agency.gov");
    expect(bob?.memberships).toHaveLength(1);
  });

  it("reports an error when power levels fail, even if member lists loaded", async () => {
    // Moderation gating depends on ownLevel — silently falling back to 0 would
    // render a healthy-looking view with every action hidden. Power levels are
    // seeded only for Ops; HR's getPowerLevels rejects NotFound.
    const { Wrapper } = harness({
      rooms: [room("!ops:agency.gov", "Ops"), room("!hr:agency.gov", "HR")],
      members: {
        "!ops:agency.gov": [member("@alice:agency.gov", "Alice", 50)],
        "!hr:agency.gov": [member("@alice:agency.gov", "Alice")],
      },
      powerLevels: {
        "!ops:agency.gov": {
          defaultUserLevel: 0,
          events: {},
          users: { [SESSION.userId]: 100 },
          redact: 50,
          invite: 0,
          stateDefault: 50,
          ownLevel: 100,
        },
      },
    });
    const { result } = renderHook(() => useAllMembers(ROOMS), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(result.current.isError).toBe(true);
  });

  it("reports empty (not loading) for no manageable rooms", async () => {
    const { Wrapper } = harness({});
    const { result } = renderHook(() => useAllMembers([]), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(result.current.members).toEqual([]);
    expect(result.current.isError).toBe(false);
  });

  it("caps how many per-room requests run at once (P1 — no unbounded fan-out)", async () => {
    // 20 rooms → ~40 member/power requests. Instrument the layer to record peak
    // in-flight; the limiter must hold it well under that.
    const ids = Array.from({ length: 20 }, (_, i) => `!room${String(i)}:agency.gov`);
    const { dataLayer, Wrapper } = harness({
      rooms: ids.map((id, i) => room(id, `Room ${String(i)}`)),
      members: Object.fromEntries(ids.map((id) => [id, [member("@a:agency.gov", "A")]])),
      powerLevels: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            defaultUserLevel: 0,
            events: {},
            users: {},
            redact: 50,
            invite: 0,
            stateDefault: 50,
            ownLevel: 0,
          },
        ]),
      ),
    });

    let active = 0;
    let peak = 0;
    const settle = () => new Promise((r) => setTimeout(r, 5));
    const instrument =
      <T,>(orig: (...a: never[]) => Promise<T>) =>
      async (...a: never[]): Promise<T> => {
        active += 1;
        peak = Math.max(peak, active);
        await settle();
        try {
          return await orig(...a);
        } finally {
          active -= 1;
        }
      };
    dataLayer.listMembers = instrument(dataLayer.listMembers.bind(dataLayer));
    dataLayer.getPowerLevels = instrument(dataLayer.getPowerLevels.bind(dataLayer));

    const rooms = ids.map((id, i) => ({ id, name: `Room ${String(i)}` }));
    const { result } = renderHook(() => useAllMembers(rooms), { wrapper: Wrapper });
    await waitFor(
      () => {
        expect(result.current.isLoading).toBe(false);
      },
      { timeout: 3000 },
    );

    // Parallelism happened (peak > 1) but stayed capped, not ~40.
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(6);
    expect(result.current.members).toHaveLength(1);
  });
});
