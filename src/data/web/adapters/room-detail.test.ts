import { describe, it, expect } from "vitest";
import type { MatrixClient, MatrixEvent, Room, RoomState } from "matrix-js-sdk";
import { roomToDetailDto } from "./room-detail";

interface StubRoomOpts {
  roomId?: string;
  name?: string;
  joinRule?: string;
  historyVisibility?: string;
  canonicalAlias?: string;
}

function stubRoom(opts: StubRoomOpts = {}): Room {
  const stateEvents = new Map<string, MatrixEvent>();
  if (opts.joinRule !== undefined) {
    stateEvents.set("m.room.join_rules|", {
      getContent: () => ({ join_rule: opts.joinRule }),
    } as unknown as MatrixEvent);
  }
  if (opts.historyVisibility !== undefined) {
    stateEvents.set("m.room.history_visibility|", {
      getContent: () => ({ history_visibility: opts.historyVisibility }),
    } as unknown as MatrixEvent);
  }
  if (opts.canonicalAlias !== undefined) {
    stateEvents.set("m.room.canonical_alias|", {
      getContent: () => ({ alias: opts.canonicalAlias }),
    } as unknown as MatrixEvent);
  }
  const state = {
    getStateEvents: (type: string, key = "") => stateEvents.get(`${type}|${key}`) ?? null,
  } as unknown as RoomState;

  return {
    roomId: opts.roomId ?? "!r:server",
    name: opts.name ?? "Room",
    getJoinedMemberCount: () => 1,
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => 0,
    getLiveTimeline: () => ({ getState: () => state }),
    getAvatarUrl: () => null,
  } as unknown as Room;
}

function stubClient(): MatrixClient {
  // getUserId is read by powerLevelsToDto (via roomToDto's powerLevel).
  return {
    baseUrl: "https://hs.example",
    getUserId: () => "@me:server",
  } as unknown as MatrixClient;
}

describe("roomToDetailDto", () => {
  it("includes the base RoomDTO fields from roomToDto", () => {
    const dto = roomToDetailDto(stubRoom({ name: "Project X" }), stubClient());
    expect(dto.name).toBe("Project X");
    expect(dto.memberCount).toBe(1);
    expect(dto.isSpace).toBe(false);
  });

  it("reads join_rule when present (public)", () => {
    const dto = roomToDetailDto(stubRoom({ joinRule: "public" }), stubClient());
    expect(dto.joinRule).toBe("public");
  });

  it("falls back to invite when no join_rules state event is present (conservative default)", () => {
    const dto = roomToDetailDto(stubRoom({}), stubClient());
    expect(dto.joinRule).toBe("invite");
  });

  it("falls back to invite for an unknown join_rule value (defensive)", () => {
    const dto = roomToDetailDto(stubRoom({ joinRule: "made-up" }), stubClient());
    expect(dto.joinRule).toBe("invite");
  });

  it("reads history_visibility when present (world_readable)", () => {
    const dto = roomToDetailDto(stubRoom({ historyVisibility: "world_readable" }), stubClient());
    expect(dto.historyVisibility).toBe("world_readable");
  });

  it("falls back to shared when no history_visibility state event is present", () => {
    const dto = roomToDetailDto(stubRoom({}), stubClient());
    expect(dto.historyVisibility).toBe("shared");
  });

  it("falls back to shared for an unknown history_visibility value (defensive)", () => {
    const dto = roomToDetailDto(stubRoom({ historyVisibility: "bogus" }), stubClient());
    expect(dto.historyVisibility).toBe("shared");
  });

  it("populates canonicalAlias when m.room.canonical_alias has a non-empty alias", () => {
    const dto = roomToDetailDto(stubRoom({ canonicalAlias: "#general:server" }), stubClient());
    expect(dto.canonicalAlias).toBe("#general:server");
  });

  it("omits canonicalAlias when the alias is empty (exactOptionalPropertyTypes)", () => {
    const dto = roomToDetailDto(stubRoom({ canonicalAlias: "" }), stubClient());
    expect(dto.canonicalAlias).toBeUndefined();
    expect("canonicalAlias" in dto).toBe(false);
  });

  it("omits canonicalAlias when no canonical_alias state event is present", () => {
    const dto = roomToDetailDto(stubRoom({}), stubClient());
    expect(dto.canonicalAlias).toBeUndefined();
    expect("canonicalAlias" in dto).toBe(false);
  });

  it("leaves spaceIds as an empty array (deferred to getSpaceTree)", () => {
    const dto = roomToDetailDto(stubRoom({}), stubClient());
    expect(dto.spaceIds).toEqual([]);
  });
});
