import { describe, it, expect } from "vitest";
import type { MatrixClient, MatrixEvent, Room, RoomMember, RoomState, User } from "matrix-js-sdk";
import { membersToDtos, memberToDto, powerLevelsToDto } from "./members";

interface MemberOpts {
  userId: string;
  name?: string;
  powerLevel?: number;
  avatarUrl?: string | null;
  avatarMxc?: string;
}

function stubMember(opts: MemberOpts): RoomMember {
  return {
    userId: opts.userId,
    name: opts.name ?? opts.userId,
    rawDisplayName: opts.name ?? "",
    powerLevel: opts.powerLevel ?? 0,
    getAvatarUrl: () => opts.avatarUrl ?? null,
    getMxcAvatarUrl: () => opts.avatarMxc,
  } as unknown as RoomMember;
}

interface ClientOpts {
  baseUrl?: string;
  userId?: string;
  users?: Record<string, Partial<User>>;
}

function stubClient(opts: ClientOpts = {}): MatrixClient {
  return {
    baseUrl: opts.baseUrl ?? "https://hs.example",
    getUserId: () => opts.userId ?? "@me:server",
    getUser: (id: string) => (opts.users?.[id] as User | undefined) ?? null,
  } as unknown as MatrixClient;
}

interface RoomOpts {
  members?: RoomMember[];
  powerLevels?: {
    users_default?: number;
    events?: Record<string, number>;
    users?: Record<string, number>;
    redact?: number;
    invite?: number;
    state_default?: number;
  };
}

function stubRoom(opts: RoomOpts = {}): Room {
  const stateEvents = new Map<string, MatrixEvent>();
  if (opts.powerLevels) {
    stateEvents.set("m.room.power_levels|", {
      getContent: () => opts.powerLevels,
    } as unknown as MatrixEvent);
  }
  const state = {
    getStateEvents: (type: string, key = "") => stateEvents.get(`${type}|${key}`) ?? null,
  } as unknown as RoomState;
  return {
    getJoinedMembers: () => opts.members ?? [],
    getLiveTimeline: () => ({ getState: () => state }),
  } as unknown as Room;
}

describe("memberToDto", () => {
  it("maps userId, display name, power level, and role", () => {
    const dto = memberToDto(
      stubMember({ userId: "@bob:server", name: "Bob", powerLevel: 50 }),
      stubClient(),
    );
    expect(dto).toMatchObject({
      userId: "@bob:server",
      displayName: "Bob",
      powerLevel: 50,
      role: "moderator",
    });
  });

  it("falls back to the userId localpart when no display name is set", () => {
    const dto = memberToDto(stubMember({ userId: "@carol:server" }), stubClient());
    expect(dto.displayName).toBe("carol");
  });

  it("omits avatarUrl when the member has none", () => {
    const dto = memberToDto(stubMember({ userId: "@bob:server", avatarUrl: null }), stubClient());
    expect(dto.avatarUrl).toBeUndefined();
  });

  it("reads the raw mxc avatar (for blob display)", () => {
    const dto = memberToDto(
      stubMember({ userId: "@bob:server", avatarMxc: "mxc://hs/bob" }),
      stubClient(),
    );
    expect(dto.avatarMxc).toBe("mxc://hs/bob");
  });

  it("omits avatarMxc when the member has none", () => {
    const dto = memberToDto(stubMember({ userId: "@bob:server" }), stubClient());
    expect(dto.avatarMxc).toBeUndefined();
  });

  it("includes a converted avatarUrl when present", () => {
    const dto = memberToDto(
      stubMember({ userId: "@bob:server", avatarUrl: "https://hs/avatar.png" }),
      stubClient(),
    );
    expect(dto.avatarUrl).toBe("https://hs/avatar.png");
  });

  it("reports presence from the client's User, defaulting to offline", () => {
    const online = memberToDto(
      stubMember({ userId: "@bob:server" }),
      stubClient({ users: { "@bob:server": { presence: "online" } } }),
    );
    expect(online.presence).toBe("online");
    const unknown = memberToDto(stubMember({ userId: "@nouser:server" }), stubClient());
    expect(unknown.presence).toBe("offline");
  });

  it("derives lastActiveTs from lastPresenceTs - lastActiveAgo", () => {
    const dto = memberToDto(
      stubMember({ userId: "@bob:server" }),
      stubClient({
        users: { "@bob:server": { presence: "online", lastPresenceTs: 1000, lastActiveAgo: 200 } },
      }),
    );
    expect(dto.lastActiveTs).toBe(800);
  });

  it("omits lastActiveTs when presence is not reported", () => {
    const dto = memberToDto(stubMember({ userId: "@bob:server" }), stubClient());
    expect(dto.lastActiveTs).toBeUndefined();
  });
});

describe("membersToDtos", () => {
  it("sorts by power level desc, then display name asc", () => {
    const room = stubRoom({
      members: [
        stubMember({ userId: "@carol:server", name: "Carol", powerLevel: 0 }),
        stubMember({ userId: "@alice:server", name: "Alice", powerLevel: 100 }),
        stubMember({ userId: "@bob:server", name: "Bob", powerLevel: 0 }),
        stubMember({ userId: "@dave:server", name: "Dave", powerLevel: 50 }),
      ],
    });
    expect(membersToDtos(room, stubClient()).map((m) => m.displayName)).toEqual([
      "Alice",
      "Dave",
      "Bob",
      "Carol",
    ]);
  });
});

describe("powerLevelsToDto", () => {
  it("reads defaults, events, users, and computes ownLevel from an explicit override", () => {
    const room = stubRoom({
      powerLevels: {
        users_default: 0,
        events: { "m.room.name": 50 },
        users: { "@me:server": 100, "@bob:server": 50 },
      },
    });
    const dto = powerLevelsToDto(room, stubClient({ userId: "@me:server" }));
    expect(dto).toEqual({
      defaultUserLevel: 0,
      events: { "m.room.name": 50 },
      users: { "@me:server": 100, "@bob:server": 50 },
      redact: 50,
      invite: 0,
      stateDefault: 50,
      ownLevel: 100,
    });
  });

  it("falls back ownLevel to the default when the user has no override", () => {
    const room = stubRoom({ powerLevels: { users_default: 10, users: {} } });
    const dto = powerLevelsToDto(room, stubClient({ userId: "@me:server" }));
    expect(dto.ownLevel).toBe(10);
  });

  it("reads an explicit redact level, and defaults it to 50 when absent", () => {
    const withRedact = stubRoom({ powerLevels: { redact: 75 } });
    expect(powerLevelsToDto(withRedact, stubClient({ userId: "@me:server" })).redact).toBe(75);
    const noRedact = stubRoom({ powerLevels: { users_default: 0 } });
    expect(powerLevelsToDto(noRedact, stubClient({ userId: "@me:server" })).redact).toBe(50);
  });

  it("reads an explicit invite level, and defaults it to the spec's 0 when absent", () => {
    // 0, not 50: the Matrix default for `invite` is "anyone in the room", which
    // is why an unconfigured room lets ordinary members invite. Reading 50 here
    // would hide the invite control from every member of every default room.
    const withInvite = stubRoom({ powerLevels: { invite: 100 } });
    expect(powerLevelsToDto(withInvite, stubClient({ userId: "@me:server" })).invite).toBe(100);
    const noInvite = stubRoom({ powerLevels: { users_default: 0 } });
    expect(powerLevelsToDto(noInvite, stubClient({ userId: "@me:server" })).invite).toBe(0);
  });

  it("reads an explicit state_default, and defaults it to the spec's 50 when absent", () => {
    // The bar for any state event `events` does not name. Assumed rather than
    // read, every UI gate judges a room that moves it against the wrong
    // threshold — offering controls the homeserver refuses, or hiding ones it
    // would allow.
    const raised = stubRoom({ powerLevels: { state_default: 100 } });
    expect(powerLevelsToDto(raised, stubClient({ userId: "@me:server" })).stateDefault).toBe(100);
    const open = stubRoom({ powerLevels: { state_default: 0 } });
    expect(powerLevelsToDto(open, stubClient({ userId: "@me:server" })).stateDefault).toBe(0);
    const unset = stubRoom({ powerLevels: { users_default: 0 } });
    expect(powerLevelsToDto(unset, stubClient({ userId: "@me:server" })).stateDefault).toBe(50);
  });

  it("yields Matrix defaults for a room with no power_levels event", () => {
    const dto = powerLevelsToDto(stubRoom(), stubClient({ userId: "@me:server" }));
    expect(dto).toEqual({
      defaultUserLevel: 0,
      events: {},
      users: {},
      redact: 50,
      invite: 0,
      stateDefault: 50,
      ownLevel: 0,
    });
  });
});
