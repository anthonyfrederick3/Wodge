import { describe, it, expect } from "vitest";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomInviteDTO } from "@chat/contracts/dtos/rooms";
import type { EventByType } from "@chat/contracts/events";
import { DataLayerError } from "./errors";
import { InMemoryDataLayer } from "./in-memory-data-layer";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function invite(over: Partial<RoomInviteDTO> = {}): RoomInviteDTO {
  return {
    roomId: "!inv:agency.gov",
    name: "Project X",
    isDm: false,
    inviterId: "@admin:agency.gov",
    ...over,
  };
}

describe("InMemoryDataLayer — invites", () => {
  it("listInvites rejects NotAuthenticated when signed out", async () => {
    const layer = new InMemoryDataLayer();
    await expect(layer.listInvites()).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
    );
  });

  it("accepting an invite via joinRoom promotes it to a joined room and drops it from listInvites", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION, invites: [invite()] });
    const updated: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => updated.push(e));

    const room = await layer.joinRoom("!inv:agency.gov");

    expect(room.id).toBe("!inv:agency.gov");
    expect(room.name).toBe("Project X");
    expect(updated.some((e) => e.roomId === "!inv:agency.gov")).toBe(true);
    // No longer pending…
    await expect(layer.listInvites()).resolves.toEqual([]);
    // …and now in the room list.
    const rooms = await layer.listRooms({});
    expect(rooms.some((r) => r.id === "!inv:agency.gov")).toBe(true);
  });

  it("carries the DM flag from the invite onto the accepted room", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION, invites: [invite({ isDm: true })] });
    const room = await layer.joinRoom("!inv:agency.gov");
    expect(room.isDm).toBe(true);
  });

  it("accepting a space invite joins it as a space (rail), not a room (no RoomView)", async () => {
    const layer = new InMemoryDataLayer({
      session: SESSION,
      invites: [invite({ roomId: "!space:agency.gov", name: "FirstSpace", isSpace: true })],
    });

    const joined = await layer.joinRoom("!space:agency.gov");

    expect(joined.isSpace).toBe(true);
    // It shows in the space rail…
    expect((await layer.listSpaces()).some((s) => s.id === "!space:agency.gov")).toBe(true);
    // …and NOT in the room list (which would open it as a RoomView).
    expect((await layer.listRooms({})).some((r) => r.id === "!space:agency.gov")).toBe(false);
    await expect(layer.listInvites()).resolves.toEqual([]);
  });

  it("declining an invite via leaveRoom removes it from listInvites and emits room.removed", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION, invites: [invite()] });
    const removed: EventByType<"room.removed">[] = [];
    layer.subscribe("room.removed", (e) => removed.push(e));

    await layer.leaveRoom("!inv:agency.gov");

    expect(removed).toContainEqual({ type: "room.removed", roomId: "!inv:agency.gov" });
    await expect(layer.listInvites()).resolves.toEqual([]);
  });
});
