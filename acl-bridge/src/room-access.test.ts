import {
  readBoardLifecycle,
  readBoardRoom,
  readMembership,
  readPowerLevel,
} from "./room-access.js";

const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });

describe("readBoardRoom", () => {
  it("confirms board ownership when the state event is readable", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok({ title: "Kickoff" }));
    expect(
      await readBoardRoom(
        "https://hs.example.org",
        "tok",
        "board-1",
        "!room:example.org",
        fetchImpl,
      ),
    ).toBe(true);
    // `!` is an RFC 3986 sub-delim, so encodeURIComponent leaves it alone and
    // it is legal unencoded in a path segment. matrix-js-sdk sends it the same
    // way. (The plan's expected URL assumed `%21`.)
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://hs.example.org/_matrix/client/v3/rooms/!room%3Aexample.org/state/us.teambespin.chat.board/board-1",
      { headers: { Authorization: "Bearer tok" } },
    );
  });

  it("denies when the user cannot read room state", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 403 });
    expect(
      await readBoardRoom(
        "https://hs.example.org",
        "tok",
        "board-1",
        "!room:example.org",
        fetchImpl,
      ),
    ).toBe(false);
  });

  it("denies when the board does not exist in that room", async () => {
    // 404 and 403 must both deny. One call proves membership AND existence, so
    // the two are deliberately not distinguished to the caller — telling them
    // apart would leak whether a board id exists in a room they cannot see.
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    expect(
      await readBoardRoom(
        "https://hs.example.org",
        "tok",
        "board-1",
        "!room:example.org",
        fetchImpl,
      ),
    ).toBe(false);
  });

  it.each([500, 502, 429, 401])(
    "throws rather than denying when the homeserver returns %i",
    async (status) => {
      // A rate-limited or briefly-down homeserver has not answered the
      // question. Collapsing that to `false` is a permission decision made
      // from a response nobody read — and a caller can retry a throw, but
      // cannot retry a `false`.
      const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status });
      await expect(
        readBoardRoom("https://hs.example.org", "tok", "board-1", "!room:example.org", fetchImpl),
      ).rejects.toThrow(new RegExp(String(status)));
    },
  );

  it("percent-encodes ids so a crafted one cannot reach another endpoint", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok({}));
    await readBoardRoom(
      "https://hs.example.org",
      "tok",
      "../../../admin/v1/users",
      "!room:example.org",
      fetchImpl,
    );
    const [url] = fetchImpl.mock.calls[0] as [string];
    // A path-traversing board id must stay a path SEGMENT, not become a path.
    expect(url).not.toContain("../");
    expect(url).toContain("%2F");
  });
});

describe("readPowerLevel", () => {
  const levels = ok({ users_default: 0, users: { "@bob:example.org": 50 } });

  it("reads a user's power level, falling back to users_default", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(levels);
    expect(
      await readPowerLevel(
        "https://hs.example.org",
        "tok",
        "!r:example.org",
        "@bob:example.org",
        fetchImpl,
      ),
    ).toBe(50);
    expect(
      await readPowerLevel(
        "https://hs.example.org",
        "tok",
        "!r:example.org",
        "@eve:example.org",
        fetchImpl,
      ),
    ).toBe(0);
  });

  it("falls back to 0 when the room omits users_default", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok({ users: {} }));
    expect(
      await readPowerLevel(
        "https://hs.example.org",
        "tok",
        "!r:example.org",
        "@eve:example.org",
        fetchImpl,
      ),
    ).toBe(0);
  });

  it("throws rather than defaulting when power levels cannot be read", async () => {
    // Returning 0 here would silently downgrade a moderator to a member on a
    // transient error — a permission decision made from an unread response.
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 403 });
    await expect(
      readPowerLevel(
        "https://hs.example.org",
        "tok",
        "!r:example.org",
        "@bob:example.org",
        fetchImpl,
      ),
    ).rejects.toThrow(/power level/i);
  });

  it("ignores a non-numeric level rather than trusting it", async () => {
    // `"50"` or `null` from a malformed room must not become a power level:
    // string comparison against a numeric threshold does not do what it looks
    // like it does.
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(ok({ users_default: 0, users: { "@bob:example.org": "50" } }));
    expect(
      await readPowerLevel(
        "https://hs.example.org",
        "tok",
        "!r:example.org",
        "@bob:example.org",
        fetchImpl,
      ),
    ).toBe(0);
  });
});

const HS = "https://hs.example.org";

describe("readMembership", () => {
  it("reports the membership the room records", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok({ membership: "join" }));
    expect(
      await readMembership(HS, "svc", "!room:example.org", "@bob:example.org", fetchImpl),
    ).toBe("join");
    expect(fetchImpl).toHaveBeenCalledWith(
      `${HS}/_matrix/client/v3/rooms/!room%3Aexample.org/state/m.room.member/%40bob%3Aexample.org`,
      { headers: { Authorization: "Bearer svc" } },
    );
  });

  it("returns the membership rather than a boolean", async () => {
    // "invite" and "ban" both mean the board stays shut, but a caller logging
    // the refusal wants to say which.
    const fetchImpl = vi.fn().mockResolvedValue(ok({ membership: "ban" }));
    expect(await readMembership(HS, "svc", "!r:example.org", "@bob:example.org", fetchImpl)).toBe(
      "ban",
    );
  });

  it("reports no membership when the room has no member event", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    expect(
      await readMembership(HS, "svc", "!r:example.org", "@bob:example.org", fetchImpl),
    ).toBeNull();
  });

  it("throws on a 200 that carries no membership", async () => {
    // `m.room.member` always has one, so its absence is the homeserver failing
    // to answer. Only the 404 establishes that no membership exists — reducing
    // this to null would deny a joined user and cache it for the full TTL.
    const fetchImpl = vi.fn().mockResolvedValue(ok({ displayname: "Bob" }));
    await expect(
      readMembership(HS, "svc", "!r:example.org", "@bob:example.org", fetchImpl),
    ).rejects.toThrow(/membership/i);
  });

  it("throws when the SERVICE cannot read the room", async () => {
    // A 403 here is about the service, not the user. Read as a denial it would
    // lock out every member of a room the service was merely removed from.
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 403 });
    await expect(
      readMembership(HS, "svc", "!r:example.org", "@bob:example.org", fetchImpl),
    ).rejects.toThrow(/cannot read/i);
  });
});

describe("readBoardLifecycle", () => {
  it("reports the lifecycle the board state carries", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok({ lifecycle: "archived" }));
    expect(await readBoardLifecycle(HS, "svc", "board-1", "!r:example.org", fetchImpl)).toBe(
      "archived",
    );
  });

  it("reports no board when the room holds none by that id", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    expect(await readBoardLifecycle(HS, "svc", "gone", "!r:example.org", fetchImpl)).toBeNull();
  });

  it("throws on a lifecycle it cannot read, rather than reporting no board", async () => {
    // The distinction is destructive: the retention sweep deletes on null, so
    // an unreadable lifecycle reported as "absent" lets any member of an
    // opted-in room destroy a board's stored scene by writing garbage into its
    // state event.
    for (const lifecycle of ["sort-of-deleted", 7, null, undefined]) {
      const fetchImpl = vi.fn().mockResolvedValue(ok({ lifecycle }));
      await expect(
        readBoardLifecycle(HS, "svc", "board-1", "!r:example.org", fetchImpl),
      ).rejects.toThrow(/unreadable lifecycle/i);
    }
  });

  it("throws on a 200 that is not board state at all", async () => {
    // A member writing `lifecycle: "sort-of-deleted"` is ordinary and yields
    // null. A response that is not even an object is the homeserver failing to
    // answer, and only one of those two is cacheable.
    for (const body of ["not an object", null, 7, ["lifecycle"]]) {
      // An array is the one that gets through a `typeof` check: it reads
      // `lifecycle` as undefined, so the board would look absent and the denial
      // would be cached for the full TTL.
      const fetchImpl = vi.fn().mockResolvedValue(ok(body));
      await expect(
        readBoardLifecycle(HS, "svc", "board-1", "!r:example.org", fetchImpl),
      ).rejects.toThrow(/board state/i);
    }
  });

  it("throws when the SERVICE cannot read the room", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 502 });
    await expect(
      readBoardLifecycle(HS, "svc", "board-1", "!r:example.org", fetchImpl),
    ).rejects.toThrow(/cannot read/i);
  });
});
