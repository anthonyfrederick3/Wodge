import { describe, it, expect, vi, beforeEach } from "vitest";
import type { RoomFilter } from "@chat/contracts/dtos/rooms";
import type { DataLayerEvent } from "@chat/contracts/events";
import { DataLayerError } from "../errors";

// Capture the invoke calls + the bridge's event callback (vi.hoisted so the mock
// factories can reference them despite hoisting).
const { invokeMock, bridge } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  bridge: { cb: undefined as ((e: { payload: unknown }) => void) | undefined },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args?: Record<string, unknown>): Promise<unknown> =>
    invokeMock(command, args) as Promise<unknown>,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (_name: string, cb: (e: { payload: unknown }) => void): Promise<() => void> => {
    bridge.cb = cb;
    return Promise.resolve(() => undefined);
  },
}));

const { TauriDataLayer } = await import("./TauriDataLayer");

describe("TauriDataLayer", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    bridge.cb = undefined;
  });

  it("loginPassword delegates to the login_password command with server + credentials", async () => {
    invokeMock.mockResolvedValue({ userId: "@a:x" });
    const session = await new TauriDataLayer().loginPassword("https://hs.gov", "alice", "pw");
    expect(invokeMock).toHaveBeenCalledWith("login_password", {
      server: "https://hs.gov",
      username: "alice",
      password: "pw",
    });
    expect(session).toEqual({ userId: "@a:x" });
  });

  it("registerAccount delegates to the register_account command", async () => {
    invokeMock.mockResolvedValue(null);
    await new TauriDataLayer().registerAccount("https://hs.gov", "alice", "pw");
    expect(invokeMock).toHaveBeenCalledWith("register_account", {
      server: "https://hs.gov",
      username: "alice",
      password: "pw",
    });
  });

  it("currentSession and logout delegate to their commands", async () => {
    invokeMock.mockResolvedValue(null);
    const dl = new TauriDataLayer();
    await dl.currentSession();
    expect(invokeMock).toHaveBeenCalledWith("current_session", undefined);
    await dl.logout();
    expect(invokeMock).toHaveBeenCalledWith("logout", undefined);
  });

  it("an un-wired method rejects with an Unsupported DataLayerError", async () => {
    await expect(new TauriDataLayer().resendMessage("!r:x", "txn1")).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "Unsupported",
    );
  });

  it("listOwnDevices / signOutDevice / signOutOtherDevices delegate to their commands", async () => {
    const devices = [
      {
        deviceId: "D1",
        displayName: "Phone",
        isCurrent: true,
        verified: true,
        lastSeenTs: 9,
        lastSeenIp: null,
      },
    ];
    invokeMock.mockResolvedValue(devices);
    const dl = new TauriDataLayer();
    expect(await dl.listOwnDevices()).toEqual(devices);
    expect(invokeMock).toHaveBeenCalledWith("list_own_devices", undefined);
    invokeMock.mockResolvedValue(undefined);
    await dl.signOutDevice("D2", "pw");
    expect(invokeMock).toHaveBeenCalledWith("sign_out_device", { deviceId: "D2", password: "pw" });
    await dl.signOutOtherDevices("pw");
    expect(invokeMock).toHaveBeenCalledWith("sign_out_other_devices", { password: "pw" });
  });

  it("search parses operators — strips them from the term, forwards refs (shared parser)", async () => {
    invokeMock.mockResolvedValue({ items: [], nextCursor: undefined });
    const query = {
      raw: "budget in:backend from:@alice:x",
      scope: { kind: "global" as const },
      sort: "recent" as const,
    };
    await new TauriDataLayer().search(query, null, 20);
    expect(invokeMock).toHaveBeenCalledWith("search", {
      term: "budget", // operators stripped — no longer literal search text
      roomRefs: ["backend"],
      spaceRefs: [],
      scope: { kind: "global" },
      sort: "recent",
      cursor: null,
      limit: 20,
    });
  });

  it("search rejects a non-positive limit before invoking (shared pagination invariant)", async () => {
    await expect(
      new TauriDataLayer().search({ raw: "x", scope: { kind: "global" }, sort: "recent" }, null, 0),
    ).rejects.toSatisfy((e) => DataLayerError.is(e) && e.code === "InvalidInput");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("search applies the from: filter to the returned hits (shared matcher)", async () => {
    const hit = (senderId: string) => ({
      eventId: "$e",
      roomId: "!r:x",
      roomName: "R",
      senderId,
      senderDisplayName: senderId,
      ts: 5,
      snippet: "budget",
      msgType: "m.text",
      hasAttachment: false,
      encryptedNoKeys: false,
    });
    invokeMock.mockResolvedValue({
      items: [hit("@alice:x"), hit("@bob:x")],
      nextCursor: undefined,
    });
    const res = await new TauriDataLayer().search(
      { raw: "budget from:@alice:x", scope: { kind: "global" }, sort: "recent" },
      null,
      20,
    );
    expect(res.items.map((h) => h.senderId)).toEqual(["@alice:x"]); // @bob dropped by from:
  });

  it("search short-circuits an empty / filter-only query without invoking", async () => {
    const dl = new TauriDataLayer();
    expect(
      await dl.search({ raw: "   ", scope: { kind: "global" }, sort: "recent" }, null, 20),
    ).toEqual({ items: [], nextCursor: undefined });
    expect(
      await dl.search({ raw: "from:@a:x", scope: { kind: "global" }, sort: "recent" }, null, 20),
    ).toEqual({ items: [], nextCursor: undefined });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("isServerAdmin / listUsers delegate to their admin commands", async () => {
    invokeMock.mockResolvedValue(true);
    expect(await new TauriDataLayer().isServerAdmin()).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("is_server_admin", undefined);
    const page = {
      items: [{ userId: "@a:x", displayName: null, isServerAdmin: false, deactivated: false }],
    };
    invokeMock.mockResolvedValue(page);
    expect(await new TauriDataLayer().listUsers(null, 50)).toEqual(page);
    expect(invokeMock).toHaveBeenCalledWith("list_users", { cursor: null, limit: 50 });
  });

  it("admin write + room-oversight methods delegate to their commands", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    await dl.deactivateUser("@u:x");
    expect(invokeMock).toHaveBeenCalledWith("deactivate_user", { userId: "@u:x" });
    await dl.resetUserPassword("@u:x", "pw");
    expect(invokeMock).toHaveBeenCalledWith("reset_user_password", {
      userId: "@u:x",
      newPassword: "pw",
    });
    await dl.destroyRoom("!r:x");
    expect(invokeMock).toHaveBeenCalledWith("destroy_room", { roomId: "!r:x" });
    const user = { userId: "@bob:x", displayName: "Bob", isServerAdmin: false, deactivated: false };
    invokeMock.mockResolvedValue(user);
    expect(await dl.createUser("bob", "pw", "Bob")).toEqual(user);
    expect(invokeMock).toHaveBeenCalledWith("create_user", {
      localpart: "bob",
      password: "pw",
      displayName: "Bob",
    });
    const page = { items: [{ roomId: "!r:x", name: "R", joinedMembers: 3 }] };
    invokeMock.mockResolvedValue(page);
    expect(await dl.listAllRooms(null, 50)).toEqual(page);
    expect(invokeMock).toHaveBeenCalledWith("list_all_rooms", { cursor: null, limit: 50 });
  });

  it("records audited actions in-session and serves them via getAuditLog (parity)", async () => {
    const dl = new TauriDataLayer();
    // No session yet → getAuditLog rejects NotAuthenticated.
    await expect(dl.getAuditLog(null, null, 10)).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
    );
    // Establish a session — starts the recorder with the actor.
    invokeMock.mockResolvedValue({ userId: "@admin:x", deviceId: "D1" });
    await dl.loginPassword("https://hs.gov", "admin", "pw");
    // An audited moderation action.
    invokeMock.mockResolvedValue(undefined);
    await dl.kickMember("!r:x", "@bob:x", "spam");
    const page = await dl.getAuditLog(null, null, 10);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      action: "kick_member",
      result: "success",
      actor: { userId: "@admin:x", deviceId: "D1" },
      target: { roomId: "!r:x", userId: "@bob:x" },
      context: { reason: "spam" },
    });
    // A refusal records "denied", not "failed": AuditResult separates a policy
    // refusal from a system fault, and the web layer has always drawn that line.
    // Recording both as "failed" here meant the same refusal read differently
    // depending on which build the user was running.
    invokeMock.mockRejectedValueOnce(DataLayerError.of("Forbidden", "nope"));
    await expect(dl.banMember("!r:x", "@eve:x", null)).rejects.toBeInstanceOf(DataLayerError);
    expect((await dl.getAuditLog(null, null, 10)).items[0]).toMatchObject({
      action: "ban_member",
      result: "denied",
    });
    // A system fault is still "failed".
    invokeMock.mockRejectedValueOnce(DataLayerError.of("NetworkError", "down"));
    await expect(dl.banMember("!r:x", "@eve:x", null)).rejects.toBeInstanceOf(DataLayerError);
    expect((await dl.getAuditLog(null, null, 10)).items[0]).toMatchObject({
      action: "ban_member",
      result: "failed",
    });
    // A client-side rejection never reached the server, so it is neither — and
    // is recorded not at all, matching the web layer.
    const before = (await dl.getAuditLog(null, null, 10)).items.length;
    invokeMock.mockRejectedValueOnce(DataLayerError.of("InvalidInput", "blank"));
    await expect(dl.banMember("!r:x", "@eve:x", null)).rejects.toBeInstanceOf(DataLayerError);
    expect((await dl.getAuditLog(null, null, 10)).items).toHaveLength(before);
    // logout drops the in-session log.
    invokeMock.mockResolvedValue(undefined);
    await dl.logout();
    await expect(dl.getAuditLog(null, null, 10)).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
    );
  });

  it("discoverHomeserver delegates to discover_homeserver", async () => {
    const info = {
      url: "https://hs.gov",
      supportsPassword: true,
      supportsSso: false,
      supportsSlidingSync: false,
      ssoIdentityProviders: [],
    };
    invokeMock.mockResolvedValue(info);
    expect(await new TauriDataLayer().discoverHomeserver("hs.gov")).toEqual(info);
    expect(invokeMock).toHaveBeenCalledWith("discover_homeserver", { host: "hs.gov" });
  });

  it("getReadMarker delegates to get_read_marker", async () => {
    invokeMock.mockResolvedValue("$evt");
    expect(await new TauriDataLayer().getReadMarker("!r:x")).toBe("$evt");
    expect(invokeMock).toHaveBeenCalledWith("get_read_marker", { roomId: "!r:x" });
  });

  it("getMembership delegates to get_membership and passes null through", async () => {
    invokeMock.mockResolvedValue("join");
    const dl = new TauriDataLayer();
    expect(await dl.getMembership("!r:x", "@svc:x")).toBe("join");
    expect(invokeMock).toHaveBeenCalledWith("get_membership", {
      roomId: "!r:x",
      userId: "@svc:x",
    });
    // Rust's Ok(None) crosses the bridge as null and must stay null — it is
    // the "offer re-provisioning" answer, not an absence to paper over.
    invokeMock.mockResolvedValue(null);
    expect(await dl.getMembership("!r:x", "@ghost:x")).toBeNull();
  });

  // Blob-like mock: the test env's Blob has no arrayBuffer(); the real webview Blob does.
  const blobOf = (bytes: number[], type: string): Blob =>
    ({
      type,
      arrayBuffer: () => Promise.resolve(new Uint8Array(bytes).buffer),
    }) as unknown as Blob;

  it("classifies setPowerLevel as a permission change", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    const updated = vi.fn();
    dl.subscribe("room.updated", updated);
    await dl.setPowerLevel("!r:x", "@bob:x", 50);
    // A consumer gating on capabilities must fail closed on the click, not a
    // sync round-trip later — and must be able to tell this from activity.
    expect(updated).toHaveBeenCalledWith({
      type: "room.updated",
      roomId: "!r:x",
      changed: "permissions",
    });
  });

  it("classifies enableBoards as a permission change", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    const updated = vi.fn();
    dl.subscribe("room.updated", updated);
    await dl.enableBoards("!r:x", 0);
    expect(invokeMock).toHaveBeenCalledWith("enable_boards", {
      roomId: "!r:x",
      level: 0,
      // Absent stays explicit: the Rust command defaults it to the shared
      // manager threshold, same as the web layer.
      managerLevel: null,
    });
    expect(updated).toHaveBeenCalledWith({
      type: "room.updated",
      roomId: "!r:x",
      changed: "permissions",
    });
  });

  it("signals a structural change when a board event is written", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    const updated = vi.fn();
    dl.subscribe("room.updated", updated);

    await dl.putBoardEvent("!r:x", "!r:x|b1", {
      kind: "jam",
      title: "Kickoff",
      lifecycle: "active",
      createdBy: "@alice:x",
      createdAt: 1,
      updatedAt: 1,
    });

    // The Rust command does not emit — this is the only signal. Without it a
    // created board stayed invisible until something remounted the list, which
    // in practice meant leaving the boards tab and coming back.
    expect(updated).toHaveBeenCalledWith({ type: "room.updated", roomId: "!r:x" });
  });

  it("signals a structural change when a thumbnail is written", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    const updated = vi.fn();
    dl.subscribe("room.updated", updated);

    await dl.putBoardThumbnail("!r:x", "!r:x|b1", { uri: "mxc://x/1", updatedAt: 2 });

    expect(updated).toHaveBeenCalledWith({ type: "room.updated", roomId: "!r:x" });
  });

  it("setRoomAvatar sends the blob bytes + mime and emits room.updated", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    const updated = vi.fn();
    dl.subscribe("room.updated", updated);
    await dl.setRoomAvatar("!r:x", blobOf([1, 2, 3], "image/png"));
    expect(invokeMock).toHaveBeenCalledWith("set_room_avatar", {
      roomId: "!r:x",
      bytes: [1, 2, 3],
      mime: "image/png",
    });
    expect(updated).toHaveBeenCalledWith({ type: "room.updated", roomId: "!r:x" });
  });

  it("setProfileAvatar sends the blob bytes + mime and emits session.state", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    const session = vi.fn();
    dl.subscribe("session.state", session);
    await dl.setProfileAvatar(blobOf([9, 8], "image/jpeg"));
    expect(invokeMock).toHaveBeenCalledWith("set_profile_avatar", {
      bytes: [9, 8],
      mime: "image/jpeg",
    });
    expect(session).toHaveBeenCalledWith({ type: "session.state", state: "online" });
  });

  it("searchPublicRooms / searchPublicSpaces delegate to their directory commands", async () => {
    const page = { items: [{ id: "!r:x", name: "General", memberCount: 5 }], nextCursor: "n" };
    invokeMock.mockResolvedValue(page);
    const dl = new TauriDataLayer();
    expect(await dl.searchPublicRooms("gen", null, 20)).toEqual(page);
    expect(invokeMock).toHaveBeenCalledWith("search_public_rooms", {
      query: "gen",
      cursor: null,
      limit: 20,
    });
    await dl.searchPublicSpaces("eng", "c1", 20);
    expect(invokeMock).toHaveBeenCalledWith("search_public_spaces", {
      query: "eng",
      cursor: "c1",
      limit: 20,
    });
  });

  it("enableRoomEncryption delegates to enable_room_encryption", async () => {
    invokeMock.mockResolvedValue(undefined);
    await new TauriDataLayer().enableRoomEncryption("!r:x");
    expect(invokeMock).toHaveBeenCalledWith("enable_room_encryption", { roomId: "!r:x" });
  });

  it("createSpace delegates to create_space + emits room.updated", async () => {
    const space = { id: "!s:x", name: "Eng", childCount: 0, canManage: true };
    invokeMock.mockResolvedValue(space);
    const dl = new TauriDataLayer();
    const updated = vi.fn();
    dl.subscribe("room.updated", updated);
    expect(await dl.createSpace({ name: "Eng", visibility: "private", invite: ["@b:x"] })).toEqual(
      space,
    );
    expect(invokeMock).toHaveBeenCalledWith("create_space", {
      name: "Eng",
      visibility: "private",
      invite: ["@b:x"],
    });
    expect(updated).toHaveBeenCalledWith({ type: "room.updated", roomId: "!s:x" });
  });

  it("createDm delegates to create_dm + emits room.updated", async () => {
    const room = { id: "!d:x", name: "Bob", isDm: true, unread: { total: 0 }, lastActivityTs: 1 };
    invokeMock.mockResolvedValue(room);
    const dl = new TauriDataLayer();
    const updated = vi.fn();
    dl.subscribe("room.updated", updated);
    expect(await dl.createDm("@bob:x")).toEqual(room);
    expect(invokeMock).toHaveBeenCalledWith("create_dm", { userId: "@bob:x" });
    expect(updated).toHaveBeenCalledWith({ type: "room.updated", roomId: "!d:x" });
  });

  it("listBannedMembers delegates to list_banned_members", async () => {
    const page = { items: [], nextCursor: undefined };
    invokeMock.mockResolvedValue(page);
    await new TauriDataLayer().listBannedMembers("!r:x", null, 20);
    expect(invokeMock).toHaveBeenCalledWith("list_banned_members", {
      roomId: "!r:x",
      cursor: null,
      limit: 20,
    });
  });

  it("getRoom delegates to get_room and returns the RoomDetailDTO", async () => {
    const detail = {
      id: "!r:x",
      name: "Room",
      joinRule: "invite",
      historyVisibility: "shared",
      spaceIds: [],
    };
    invokeMock.mockResolvedValue(detail);
    expect(await new TauriDataLayer().getRoom("!r:x")).toEqual(detail);
    expect(invokeMock).toHaveBeenCalledWith("get_room", { roomId: "!r:x" });
  });

  it("listRooms filters isDm and sorts by lastActivityTs desc (event cache makes it real)", async () => {
    invokeMock.mockResolvedValue([
      { id: "!a:x", name: "Older", isDm: false, unread: { total: 0 }, lastActivityTs: 10 },
      { id: "!b:x", name: "Dm", isDm: true, unread: { total: 0 }, lastActivityTs: 99 },
      { id: "!c:x", name: "Newer", isDm: false, unread: { total: 0 }, lastActivityTs: 30 },
    ]);
    const rooms = await new TauriDataLayer().listRooms({ isDm: false });
    expect(invokeMock).toHaveBeenCalledWith("list_rooms", undefined);
    // DM filtered out; the two rooms come back most-recent-activity first.
    expect(rooms.map((r) => r.id)).toEqual(["!c:x", "!a:x"]);
  });

  it("listRooms filters hasUnread on the (now real) unread counts", async () => {
    invokeMock.mockResolvedValue([
      { id: "!a:x", name: "Read", isDm: false, unread: { total: 0 }, lastActivityTs: 2 },
      { id: "!b:x", name: "Unread", isDm: false, unread: { total: 3 }, lastActivityTs: 1 },
    ]);
    const rooms = await new TauriDataLayer().listRooms({ hasUnread: true });
    expect(rooms.map((r) => r.id)).toEqual(["!b:x"]);
  });

  it("listRooms rejects a spaceId filter as Unsupported (not silently unfiltered)", async () => {
    const filter: RoomFilter = { spaceId: "!s:x" };
    await expect(new TauriDataLayer().listRooms(filter)).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "Unsupported",
    );
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("listDms delegates to list_rooms and keeps only DMs", async () => {
    invokeMock.mockResolvedValue([
      { id: "!a:x", name: "Room", isDm: false, unread: { total: 0 }, lastActivityTs: 1 },
      { id: "!b:x", name: "Dm", isDm: true, unread: { total: 0 }, lastActivityTs: 2 },
    ]);
    const dms = await new TauriDataLayer().listDms();
    expect(dms.map((r) => r.id)).toEqual(["!b:x"]);
  });

  it("isServerAdmin delegates to is_server_admin (false while the native admin surface is deferred)", async () => {
    invokeMock.mockResolvedValue(false);
    expect(await new TauriDataLayer().isServerAdmin()).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith("is_server_admin", undefined);
  });

  it("listSpaces delegates to list_spaces", async () => {
    const seed = [{ id: "!s:x", name: "Eng", childCount: 3, canManage: true }];
    invokeMock.mockResolvedValue(seed);
    expect(await new TauriDataLayer().listSpaces()).toEqual(seed);
    expect(invokeMock).toHaveBeenCalledWith("list_spaces", undefined);
  });

  it("listInvites delegates to list_invites", async () => {
    const seed = [
      { roomId: "!r:x", name: "Ops", isDm: false, isSpace: false, inviterId: "@bob:x" },
    ];
    invokeMock.mockResolvedValue(seed);
    expect(await new TauriDataLayer().listInvites()).toEqual(seed);
    expect(invokeMock).toHaveBeenCalledWith("list_invites", undefined);
  });

  it("listMembers delegates to list_members and returns the page", async () => {
    const page = {
      items: [
        {
          userId: "@a:x",
          displayName: "Alice",
          powerLevel: 100,
          role: "admin",
          presence: "offline",
        },
      ],
      nextCursor: "1",
    };
    invokeMock.mockResolvedValue(page);
    const res = await new TauriDataLayer().listMembers("!r:x", null, 20);
    expect(invokeMock).toHaveBeenCalledWith("list_members", {
      roomId: "!r:x",
      cursor: null,
      limit: 20,
    });
    expect(res).toEqual(page);
  });

  it("resolveMedia delegates to resolve_media and wraps the raw bytes in a Blob", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    invokeMock.mockResolvedValue(bytes);
    const blob = await new TauriDataLayer().resolveMedia("mxc://x/abc");
    expect(invokeMock).toHaveBeenCalledWith("resolve_media", { mxc: "mxc://x/abc" });
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.size).toBe(4);
  });

  it("getPowerLevels delegates to get_power_levels", async () => {
    const seed = {
      defaultUserLevel: 0,
      events: { "m.room.name": 50 },
      users: { "@a:x": 100 },
      redact: 50,
      invite: 0,
      ownLevel: 100,
    };
    invokeMock.mockResolvedValue(seed);
    expect(await new TauriDataLayer().getPowerLevels("!r:x")).toEqual(seed);
    expect(invokeMock).toHaveBeenCalledWith("get_power_levels", { roomId: "!r:x" });
  });

  it("setInvitePowerLevel delegates to set_invite_power_level and emits a permission change", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    const seen: DataLayerEvent[] = [];
    dl.subscribe("room.updated", (e) => seen.push(e));

    await dl.setInvitePowerLevel("!r:x", 100);

    // Room-scoped, with no userId: the policy belongs to the room, not a member.
    expect(invokeMock).toHaveBeenCalledWith("set_invite_power_level", {
      roomId: "!r:x",
      level: 100,
    });
    expect(seen).toContainEqual({
      type: "room.updated",
      roomId: "!r:x",
      changed: "permissions",
    });
  });

  it("setPowerLevel delegates to set_power_level", async () => {
    invokeMock.mockResolvedValue(undefined);
    await new TauriDataLayer().setPowerLevel("!r:x", "@a:x", 50);
    expect(invokeMock).toHaveBeenCalledWith("set_power_level", {
      roomId: "!r:x",
      userId: "@a:x",
      level: 50,
    });
  });

  it("kickMember / banMember / unbanMember delegate to their commands (reason passed through)", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    await dl.kickMember("!r:x", "@a:x", "spam");
    expect(invokeMock).toHaveBeenCalledWith("kick_member", {
      roomId: "!r:x",
      userId: "@a:x",
      reason: "spam",
    });
    await dl.banMember("!r:x", "@a:x", null);
    expect(invokeMock).toHaveBeenCalledWith("ban_member", {
      roomId: "!r:x",
      userId: "@a:x",
      reason: null,
    });
    await dl.unbanMember("!r:x", "@a:x");
    expect(invokeMock).toHaveBeenCalledWith("unban_member", { roomId: "!r:x", userId: "@a:x" });
  });

  it("getSpaceRooms delegates to get_space_rooms", async () => {
    const seed = [
      {
        id: "!r:x",
        name: "General",
        memberCount: 5,
        suggested: true,
        joined: false,
        isSpace: false,
      },
    ];
    invokeMock.mockResolvedValue(seed);
    expect(await new TauriDataLayer().getSpaceRooms("!s:x")).toEqual(seed);
    expect(invokeMock).toHaveBeenCalledWith("get_space_rooms", { spaceId: "!s:x" });
  });

  it("getSpaceTree delegates to get_space_tree and returns the tree", async () => {
    const tree = {
      space: { id: "!s:x", name: "Eng", childCount: 1, canManage: true },
      children: [{ id: "!r:x", name: "General", kind: "room", suggested: true }],
    };
    invokeMock.mockResolvedValue(tree);
    expect(await new TauriDataLayer().getSpaceTree("!s:x")).toEqual(tree);
    expect(invokeMock).toHaveBeenCalledWith("get_space_tree", { spaceId: "!s:x" });
  });

  it("addRoomToSpace / removeRoomFromSpace delegate to their space-child commands", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    await dl.addRoomToSpace("!s:x", "!r:x", true);
    expect(invokeMock).toHaveBeenCalledWith("add_room_to_space", {
      spaceId: "!s:x",
      roomId: "!r:x",
      suggested: true,
    });
    await dl.removeRoomFromSpace("!s:x", "!r:x");
    expect(invokeMock).toHaveBeenCalledWith("remove_room_from_space", {
      spaceId: "!s:x",
      roomId: "!r:x",
    });
  });

  it("updateRoom delegates to update_room, passing only the patch fields", async () => {
    invokeMock.mockResolvedValue(undefined);
    await new TauriDataLayer().updateRoom("!r:x", { name: "Ops", visibility: "public" });
    expect(invokeMock).toHaveBeenCalledWith("update_room", {
      roomId: "!r:x",
      name: "Ops",
      topic: undefined,
      visibility: "public",
    });
  });

  it("setDisplayName delegates to set_display_name and emits session.state", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    const session = vi.fn();
    dl.subscribe("session.state", session);
    await dl.setDisplayName("Alice");
    expect(invokeMock).toHaveBeenCalledWith("set_display_name", { name: "Alice" });
    expect(session).toHaveBeenCalledWith({ type: "session.state", state: "online" });
  });

  it("redactMessage + redactEvent both delegate to redact_event", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    await dl.redactMessage("!r:x", "$e", "spam");
    expect(invokeMock).toHaveBeenCalledWith("redact_event", {
      roomId: "!r:x",
      eventId: "$e",
      reason: "spam",
    });
    await dl.redactEvent("!r:x", "$e2", null);
    expect(invokeMock).toHaveBeenCalledWith("redact_event", {
      roomId: "!r:x",
      eventId: "$e2",
      reason: null,
    });
  });

  it("addReaction / removeReaction delegate to their commands (timeline now folds reactions)", async () => {
    invokeMock.mockResolvedValue(undefined);
    const dl = new TauriDataLayer();
    await dl.addReaction("!r:x", "$e", "👍");
    expect(invokeMock).toHaveBeenCalledWith("add_reaction", {
      roomId: "!r:x",
      eventId: "$e",
      emoji: "👍",
    });
    await dl.removeReaction("!r:x", "$e", "👍");
    expect(invokeMock).toHaveBeenCalledWith("remove_reaction", {
      roomId: "!r:x",
      eventId: "$e",
      emoji: "👍",
    });
  });

  it("editMessage delegates to edit_message with the plain body (timeline now applies edits)", async () => {
    const echo = { id: "$e", roomId: "!r:x", content: { kind: "text", plain: "fixed" } };
    invokeMock.mockResolvedValue(echo);
    expect(
      await new TauriDataLayer().editMessage("!r:x", "$e", { kind: "text", plain: "fixed" }),
    ).toEqual(echo);
    expect(invokeMock).toHaveBeenCalledWith("edit_message", {
      roomId: "!r:x",
      eventId: "$e",
      body: "fixed",
    });
  });

  it("editMessage rejects an empty body before invoking", async () => {
    await expect(
      new TauriDataLayer().editMessage("!r:x", "$e", { kind: "text", plain: "  " }),
    ).rejects.toSatisfy((e) => DataLayerError.is(e) && e.code === "InvalidInput");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("re-emits a bridged Tauri event to matching subscribers", async () => {
    const dl = new TauriDataLayer();
    // The constructor wires bridgeTauriEvents → listen asynchronously; let it attach.
    await Promise.resolve();
    const handler = vi.fn();
    dl.subscribe("room.updated", handler);

    expect(typeof bridge.cb).toBe("function");
    bridge.cb?.({ payload: { type: "room.updated", roomId: "!r:x" } });

    expect(handler).toHaveBeenCalledWith({ type: "room.updated", roomId: "!r:x" });
  });
});

describe("TauriDataLayer.boardSyncTicket", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("mints through Rust rather than in TypeScript", async () => {
    // The desktop build keeps the access token in Rust so the web bundle cannot
    // reach it. Minting here would mean passing it out, spending that property to
    // save duplicating twenty lines.
    invokeMock.mockResolvedValue("opaque-ticket");
    const layer = new TauriDataLayer();
    expect(await layer.boardSyncTicket("!r:agency.gov|abc")).toBe("opaque-ticket");
    expect(invokeMock).toHaveBeenCalledWith("mint_board_sync_ticket", {
      boardId: "!r:agency.gov|abc",
    });
  });

  it("does not swallow a refusal", async () => {
    // The mint is the first authorisation point, so this rejection is what tells
    // a user they cannot open the board.
    invokeMock.mockRejectedValue(DataLayerError.of("Forbidden", "no"));
    const layer = new TauriDataLayer();
    await expect(layer.boardSyncTicket("!r:agency.gov|abc")).rejects.toMatchObject({
      code: "Forbidden",
    });
  });
});

describe("TauriDataLayer.boardSyncUrl", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("asks the shell where the relay is", async () => {
    // The desktop page origin is the shell, not a deployment — the web build's
    // location-derived default points nowhere here. Only the Rust process (its
    // environment) knows.
    invokeMock.mockResolvedValue("wss://relay.agency.gov/jam-sync");
    const layer = new TauriDataLayer();
    expect(await layer.boardSyncUrl()).toBe("wss://relay.agency.gov/jam-sync");
    expect(invokeMock).toHaveBeenCalledWith("board_sync_url", undefined);
  });

  it("passes an unconfigured relay through as null", async () => {
    invokeMock.mockResolvedValue(null);
    const layer = new TauriDataLayer();
    expect(await layer.boardSyncUrl()).toBeNull();
  });
});
