import { isRoomMember, MembershipUnavailableError } from "./membership.js";

const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });
const HS = "https://hs.example.org";
const ROOM = "!room:example.org";
const USER = "@alice:example.org";

describe("isRoomMember", () => {
  it("admits a joined member (200 with membership: join)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok({ membership: "join" }));
    expect(await isRoomMember(HS, "tok", ROOM, USER, fetchImpl)).toBe(true);
  });

  it("checks with the user's own token, ids percent-encoded, token in the header not the URL", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok({ membership: "join" }));
    await isRoomMember(HS, "user-tok", ROOM, USER, fetchImpl);
    // `!` is an RFC 3986 sub-delim, so encodeURIComponent leaves it alone; `:` and
    // `@` are encoded so a crafted id cannot walk out of the endpoint.
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://hs.example.org/_matrix/client/v3/rooms/!room%3Aexample.org/state/m.room.member/%40alice%3Aexample.org",
      { headers: { Authorization: "Bearer user-tok" } },
    );
  });

  it.each(["invite", "leave", "ban", "knock"])(
    "denies a readable but non-join membership (%s)",
    async (membership) => {
      const fetchImpl = vi.fn().mockResolvedValue(ok({ membership }));
      expect(await isRoomMember(HS, "tok", ROOM, USER, fetchImpl)).toBe(false);
    },
  );

  it("denies a 200 whose body carries no usable membership", async () => {
    for (const body of [{}, null, "nope", { membership: 3 }]) {
      const fetchImpl = vi.fn().mockResolvedValue(ok(body));
      expect(await isRoomMember(HS, "tok", ROOM, USER, fetchImpl)).toBe(false);
    }
  });

  it.each([403, 404])("denies when the homeserver says no (%i)", async (status) => {
    // 403 (cannot see the room) and 404 (no such room from this user's view) both
    // mean "not a member", indistinguishably — matching room-access.readBoardRoom.
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status });
    expect(await isRoomMember(HS, "tok", ROOM, USER, fetchImpl)).toBe(false);
  });

  it.each([401, 429, 500, 502, 503])(
    "throws (never denies) when the homeserver did not answer (%i)",
    async (status) => {
      const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status });
      await expect(isRoomMember(HS, "tok", ROOM, USER, fetchImpl)).rejects.toBeInstanceOf(
        MembershipUnavailableError,
      );
    },
  );

  it("carries the upstream status on the unavailable error", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    await expect(isRoomMember(HS, "tok", ROOM, USER, fetchImpl)).rejects.toMatchObject({
      status: 503,
    });
  });
});
