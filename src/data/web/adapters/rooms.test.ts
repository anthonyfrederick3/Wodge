import { describe, it, expect, vi } from "vitest";
import type { MatrixClient, MatrixEvent, Room, RoomState } from "matrix-js-sdk";
import { roomToDto, roomToInviteDto } from "./rooms";

/** Minimum Room surface roomToDto reads. */
interface RoomStub {
  roomId: string;
  name: string;
  getJoinedMemberCount: () => number;
  isSpaceRoom: () => boolean;
  getLastActiveTimestamp: () => number;
  getLiveTimeline: () => { getState: () => RoomState };
  getAvatarUrl: (baseUrl: string, w: number, h: number, m: string, def: boolean) => string | null;
  getRoomUnreadNotificationCount?: (kind: "total" | "highlight") => number;
}

interface StubRoomOptions {
  roomId?: string;
  name?: string;
  memberCount?: number;
  isSpace?: boolean;
  lastActivityTs?: number;
  topic?: string;
  /** Raw m.room.join_rules `join_rule` value (drives RoomDTO.joinRule). */
  joinRule?: string;
  encryptionAlgorithm?: string;
  avatarUrl?: string;
  avatarMxc?: string;
  unread?: { total: number; highlight: number };
  /** Whether the room has a loaded m.room.create event (true for joined rooms). */
  hasCreate?: boolean;
  /** Raw m.room.power_levels content (drives RoomDTO.powerLevel via ownLevel). */
  powerLevelsContent?: Record<string, unknown>;
}

function stubRoom(opts: StubRoomOptions = {}): Room {
  const stateEvents = new Map<string, MatrixEvent>();
  if (opts.hasCreate ?? true) {
    stateEvents.set("m.room.create|", { getContent: () => ({}) } as unknown as MatrixEvent);
  }
  if (opts.topic !== undefined) {
    stateEvents.set("m.room.topic|", {
      getContent: () => ({ topic: opts.topic }),
    } as unknown as MatrixEvent);
  }
  if (opts.joinRule !== undefined) {
    stateEvents.set("m.room.join_rules|", {
      getContent: () => ({ join_rule: opts.joinRule }),
    } as unknown as MatrixEvent);
  }
  if (opts.encryptionAlgorithm !== undefined) {
    stateEvents.set("m.room.encryption|", {
      getContent: () => ({ algorithm: opts.encryptionAlgorithm }),
    } as unknown as MatrixEvent);
  }
  if (opts.avatarMxc !== undefined) {
    stateEvents.set("m.room.avatar|", {
      getContent: () => ({ url: opts.avatarMxc }),
    } as unknown as MatrixEvent);
  }
  if (opts.powerLevelsContent !== undefined) {
    stateEvents.set("m.room.power_levels|", {
      getContent: () => opts.powerLevelsContent,
    } as unknown as MatrixEvent);
  }
  const state = {
    getStateEvents: (type: string, key = "") => stateEvents.get(`${type}|${key}`) ?? null,
  } as unknown as RoomState;

  const room: RoomStub = {
    roomId: opts.roomId ?? "!r1:server",
    name: opts.name ?? "",
    getJoinedMemberCount: () => opts.memberCount ?? 0,
    isSpaceRoom: () => opts.isSpace ?? false,
    getLastActiveTimestamp: () => opts.lastActivityTs ?? 0,
    getLiveTimeline: () => ({ getState: () => state }),
    getAvatarUrl: () => opts.avatarUrl ?? null,
  };
  const unread = opts.unread;
  if (unread) {
    room.getRoomUnreadNotificationCount = (kind) =>
      kind === "highlight" ? unread.highlight : unread.total;
  }
  return room as unknown as Room;
}

function stubClient(): MatrixClient {
  // getUserId is read by powerLevelsToDto (via roomToDto's powerLevel).
  return {
    baseUrl: "https://matrix.org",
    getUserId: () => "@me:server",
  } as unknown as MatrixClient;
}

describe("roomToDto", () => {
  it("uses the room name when present", () => {
    const dto = roomToDto(stubRoom({ name: "Project X", roomId: "!x:server" }), stubClient());
    expect(dto.name).toBe("Project X");
  });

  it("falls back to roomId when name is empty", () => {
    const dto = roomToDto(stubRoom({ name: "", roomId: "!x:server" }), stubClient());
    expect(dto.name).toBe("!x:server");
  });

  it("reads the topic from the live state when present", () => {
    const dto = roomToDto(stubRoom({ topic: "weekly sync" }), stubClient());
    expect(dto.topic).toBe("weekly sync");
  });

  it("omits the topic when no m.room.topic event is present", () => {
    const dto = roomToDto(stubRoom({}), stubClient());
    expect(dto.topic).toBeUndefined();
  });

  it("reads the raw mxc avatar from m.room.avatar (for blob display)", () => {
    const dto = roomToDto(stubRoom({ avatarMxc: "mxc://server/abc" }), stubClient());
    expect(dto.avatarMxc).toBe("mxc://server/abc");
  });

  it("omits avatarMxc when there's no m.room.avatar event", () => {
    expect(roomToDto(stubRoom({}), stubClient()).avatarMxc).toBeUndefined();
  });

  it("reads the current user's powerLevel from m.room.power_levels", () => {
    const dto = roomToDto(
      stubRoom({ roomId: "!x:server", powerLevelsContent: { users: { "@me:server": 100 } } }),
      stubClient(),
    );
    expect(dto.powerLevel).toBe(100);
  });

  it("defaults powerLevel to 0 when the user has no power-levels entry", () => {
    expect(roomToDto(stubRoom({}), stubClient()).powerLevel).toBe(0);
  });

  it("derives isDm from m.direct account data", () => {
    const client = {
      baseUrl: "https://matrix.org",
      getUserId: () => "@me:server",
      getAccountData: (type: string) =>
        type === "m.direct" ? { getContent: () => ({ "@bob:server": ["!x:server"] }) } : undefined,
    } as unknown as MatrixClient;
    expect(roomToDto(stubRoom({ roomId: "!x:server" }), client).isDm).toBe(true);
    expect(roomToDto(stubRoom({ roomId: "!other:server" }), client).isDm).toBe(false);
  });

  it("isDm is false when the client exposes no m.direct (partial stub)", () => {
    expect(roomToDto(stubRoom({ roomId: "!x:server" }), stubClient()).isDm).toBe(false);
  });

  it("ignores non-string topic content (defensive)", () => {
    // Construct a state event whose content has a non-string topic.
    const stateEvents = new Map<string, MatrixEvent>();
    stateEvents.set("m.room.topic|", {
      getContent: () => ({ topic: 42 }),
    } as unknown as MatrixEvent);
    const state = {
      getStateEvents: (t: string, k = "") => stateEvents.get(`${t}|${k}`) ?? null,
    } as unknown as RoomState;
    const room = {
      roomId: "!r:server",
      name: "n",
      getJoinedMemberCount: () => 1,
      isSpaceRoom: () => false,
      getLastActiveTimestamp: () => 0,
      getLiveTimeline: () => ({ getState: () => state }),
      getAvatarUrl: () => null,
    } as unknown as Room;
    expect(roomToDto(room, stubClient()).topic).toBeUndefined();
  });

  it("reports e2ee encryption when m.room.encryption state event is present", () => {
    const dto = roomToDto(stubRoom({ encryptionAlgorithm: "m.megolm.v1.aes-sha2" }), stubClient());
    expect(dto.encryption).toEqual({ kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" });
  });

  it("falls back to encryption.kind = off when no algorithm is set", () => {
    const dto = roomToDto(stubRoom({}), stubClient());
    expect(dto.encryption).toEqual({ kind: "off" });
  });

  it("reads the join rule from m.room.join_rules", () => {
    expect(roomToDto(stubRoom({ joinRule: "public" }), stubClient()).joinRule).toBe("public");
    expect(roomToDto(stubRoom({ joinRule: "invite" }), stubClient()).joinRule).toBe("invite");
  });

  it("defaults joinRule to invite when no m.room.join_rules event is present", () => {
    expect(roomToDto(stubRoom({}), stubClient()).joinRule).toBe("invite");
  });

  it("flags spaces with isSpace = true", () => {
    const dto = roomToDto(stubRoom({ isSpace: true }), stubClient());
    expect(dto.isSpace).toBe(true);
  });

  it("reports isSpace = false for a room without a create event (no getType warning)", () => {
    // Invite/partial rooms surfaced mid-sync have no m.room.create; isSpaceRoom
    // is skipped to avoid the SDK's global-logger warning.
    const dto = roomToDto(stubRoom({ isSpace: true, hasCreate: false }), stubClient());
    expect(dto.isSpace).toBe(false);
  });

  it("populates memberCount and lastActivityTs from the SDK", () => {
    const dto = roomToDto(stubRoom({ memberCount: 7, lastActivityTs: 12345 }), stubClient());
    expect(dto.memberCount).toBe(7);
    expect(dto.lastActivityTs).toBe(12345);
  });

  it("populates unread counts when getRoomUnreadNotificationCount is available", () => {
    const dto = roomToDto(stubRoom({ unread: { total: 5, highlight: 2 } }), stubClient());
    expect(dto.unread).toEqual({ total: 5, highlight: 2, notification: 5 });
  });

  it("defaults unread to zero when the SDK doesn't expose the counter", () => {
    const dto = roomToDto(stubRoom({}), stubClient());
    expect(dto.unread).toEqual({ total: 0, highlight: 0, notification: 0 });
  });

  it("reads avatar URL via the SDK when client is provided", () => {
    const room = stubRoom({ avatarUrl: "https://matrix.org/_matrix/media/v3/thumbnail/x" });
    const getAvatarUrl = vi.fn(() => "https://matrix.org/_matrix/media/v3/thumbnail/x");
    (room as unknown as { getAvatarUrl: typeof getAvatarUrl }).getAvatarUrl = getAvatarUrl;
    const client = stubClient();
    roomToDto(room, client);
    expect(getAvatarUrl).toHaveBeenCalledWith(client.baseUrl, 96, 96, "crop", false);
  });

  it("omits avatarUrl when client is null", () => {
    const dto = roomToDto(stubRoom({ avatarUrl: "x" }), null);
    expect(dto.avatarUrl).toBeUndefined();
  });
});

describe("roomToInviteDto", () => {
  // An invited room exposes only stripped state via getLiveTimeline().getState().
  function inviteRoom(avatarMxc?: string): Room {
    const state = {
      getStateEvents: (type: string) =>
        type === "m.room.avatar" && avatarMxc !== undefined
          ? ({ getContent: () => ({ url: avatarMxc }) } as unknown as MatrixEvent)
          : null,
    } as unknown as RoomState;
    return {
      roomId: "!inv:server",
      name: "Project X",
      getDMInviter: () => undefined,
      getMember: () => null,
      getAvatarUrl: () => null,
      isSpaceRoom: () => false,
      getLiveTimeline: () => ({ getState: () => state }),
    } as unknown as Room;
  }

  const client = {
    baseUrl: "https://matrix.org",
    getUserId: () => "@me:server",
  } as unknown as MatrixClient;

  it("reads the raw mxc avatar from the invite's stripped m.room.avatar", () => {
    // The exact bug: an invitee's broken <img> — the invite must carry avatarMxc
    // for blob display.
    expect(roomToInviteDto(inviteRoom("mxc://server/inv"), client).avatarMxc).toBe(
      "mxc://server/inv",
    );
  });

  it("omits avatarMxc when the invite has no m.room.avatar", () => {
    expect(roomToInviteDto(inviteRoom(), client).avatarMxc).toBeUndefined();
  });
});
