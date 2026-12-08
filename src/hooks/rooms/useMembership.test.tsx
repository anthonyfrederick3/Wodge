import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import type { Page } from "@chat/contracts/dtos/page";
import { createQueryClient, QUERY_KEYS } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useInviteUser, useJoinRoom, useLeaveRoom } from "./useMembership";

function wrapper(layer: Partial<MatrixDataLayer>, qc: QueryClient = createQueryClient()) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

function roomsPage(items: RoomDTO[]): Page<RoomDTO> {
  return { items };
}

const ROOM: RoomDTO = {
  id: "!joined:agency.gov",
  name: "Joined",
  memberCount: 1,
  unread: { total: 0, highlight: 0, notification: 0 },
  isDm: false,
  isSpace: false,
  joinRule: "invite",
  encryption: { kind: "off" },
  powerLevel: 0,
  lastActivityTs: 1,
};

describe("useJoinRoom", () => {
  it("calls dataLayer.joinRoom and returns the room", async () => {
    const joinRoom = vi.fn().mockResolvedValue(ROOM);
    const { result } = renderHook(() => useJoinRoom(), { wrapper: wrapper({ joinRoom }) });
    result.current.mutate({ idOrAlias: "#alias:agency.gov" });
    await waitFor(() => {
      expect(result.current.data).toEqual(ROOM);
    });
    expect(joinRoom).toHaveBeenCalledWith("#alias:agency.gov");
  });
});

describe("useLeaveRoom", () => {
  it("calls dataLayer.leaveRoom with the room id", async () => {
    const leaveRoom = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useLeaveRoom(), { wrapper: wrapper({ leaveRoom }) });
    result.current.mutate({ roomId: "!r:agency.gov" });
    await waitFor(() => {
      expect(leaveRoom).toHaveBeenCalledWith("!r:agency.gov");
    });
  });

  it("optimistically removes the room from cached room lists", async () => {
    const qc = createQueryClient();
    qc.setQueryData(QUERY_KEYS.rooms, roomsPage([ROOM]));
    qc.setQueryData([...QUERY_KEYS.rooms, "dms"], roomsPage([{ ...ROOM, id: "!dm:agency.gov" }]));
    const leaveRoom = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useLeaveRoom(), {
      wrapper: wrapper({ leaveRoom }, qc),
    });

    result.current.mutate({ roomId: ROOM.id });

    await waitFor(() => {
      expect(qc.getQueryData<Page<RoomDTO>>(QUERY_KEYS.rooms)?.items).toEqual([]);
    });
    expect(qc.getQueryData<Page<RoomDTO>>([...QUERY_KEYS.rooms, "dms"])?.items).toEqual([
      { ...ROOM, id: "!dm:agency.gov" },
    ]);
  });

  it("restores cached room lists when leave fails", async () => {
    const qc = createQueryClient();
    qc.setQueryData(QUERY_KEYS.rooms, roomsPage([ROOM]));
    const leaveRoom = vi.fn().mockRejectedValue(new Error("nope"));
    const { result } = renderHook(() => useLeaveRoom(), {
      wrapper: wrapper({ leaveRoom }, qc),
    });

    result.current.mutate({ roomId: ROOM.id });

    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(qc.getQueryData<Page<RoomDTO>>(QUERY_KEYS.rooms)?.items).toEqual([ROOM]);
  });
});

describe("useInviteUser", () => {
  it("calls dataLayer.inviteUser with the bound room id + user id", async () => {
    const inviteUser = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useInviteUser("!space:agency.gov"), {
      wrapper: wrapper({ inviteUser }),
    });
    result.current.mutate("@bob:agency.gov");
    await waitFor(() => {
      expect(inviteUser).toHaveBeenCalledWith("!space:agency.gov", "@bob:agency.gov");
    });
  });
});
