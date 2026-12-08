import { AclError } from "./errors.js";
import { createAclBridge, type AclBridgeConfig } from "./index.js";

const CAPS = { managerPowerLevel: 50, editPowerLevel: 0 };

const bridgeWith = (deps: Partial<NonNullable<AclBridgeConfig["deps"]>>) =>
  createAclBridge({
    homeserver: "https://hs.example.org",
    ttlMs: 60_000,
    capabilities: CAPS,
    serviceToken: "svc-token",
    deps: {
      verifyToken: () => Promise.resolve("@alice:example.org"),
      readBoardRoom: () => Promise.resolve(true),
      readPowerLevel: () => Promise.resolve(0),
      readMembership: () => Promise.resolve("join"),
      readBoardLifecycle: () => Promise.resolve("active" as const),
      ...deps,
    },
  });

describe("canAccess", () => {
  it("grants a member the full capability set", async () => {
    const grant = await bridgeWith({}).canAccess("tok", "board-1", "!room:example.org");
    expect(grant.allowed).toBe(true);
    expect(grant.capabilities.has("edit")).toBe(true);
    expect(grant.canManage).toBe(false);
  });

  it("reports management separately from capabilities", async () => {
    const grant = await bridgeWith({
      readPowerLevel: () => Promise.resolve(50),
    }).canAccess("tok", "board-1", "!room:example.org");
    expect(grant.canManage).toBe(true);
    expect([...grant.capabilities]).not.toContain("manage");
  });

  it("denies a non-member", async () => {
    const grant = await bridgeWith({
      readBoardRoom: () => Promise.resolve(false),
    }).canAccess("tok", "board-1", "!room:example.org");
    expect(grant.allowed).toBe(false);
    expect(grant.capabilities.size).toBe(0);
    expect(grant.canManage).toBe(false);
    expect(grant.reason).toMatch(/not a member/i);
  });

  it("denies an invalid token without consulting room state", async () => {
    const readBoardRoom = vi.fn();
    const grant = await bridgeWith({
      verifyToken: () => Promise.reject(new AclError("invalid-token", "Invalid token", 401)),
      readBoardRoom,
    }).canAccess("bad", "board-1", "!room:example.org");
    expect(grant.allowed).toBe(false);
    // Establishing identity first is what keeps a bad token from probing which
    // rooms exist.
    expect(readBoardRoom).not.toHaveBeenCalled();
  });
});

describe("availability failures are not denials", () => {
  it("propagates an unavailable homeserver instead of denying", async () => {
    // Denying here would tell the shell "you may not", which it renders as a
    // permission error and the user reads as being locked out.
    await expect(
      bridgeWith({
        verifyToken: () =>
          Promise.reject(new AclError("unavailable", "homeserver returned 503", 503)),
      }).canAccess("tok", "board-1", "!room:example.org"),
    ).rejects.toBeInstanceOf(AclError);
  });

  it("does not cache an availability failure", async () => {
    let attempt = 0;
    const bridge = bridgeWith({
      verifyToken: () => {
        attempt += 1;
        return attempt === 1
          ? Promise.reject(new AclError("unavailable", "503", 503))
          : Promise.resolve("@alice:example.org");
      },
    });
    await expect(bridge.canAccess("tok", "b1", "!r:example.org")).rejects.toBeInstanceOf(AclError);
    // A cached outage would lock the user out for the whole TTL after a blip.
    const grant = await bridge.canAccess("tok", "b1", "!r:example.org");
    expect(grant.allowed).toBe(true);
  });

  it("propagates an unavailable power-level read rather than granting fewer rights", async () => {
    // Falling back to 0 here would silently strip `edit` from an editor.
    await expect(
      bridgeWith({
        readPowerLevel: () => Promise.reject(new AclError("unavailable", "503", 503)),
      }).canAccess("tok", "b1", "!r:example.org"),
    ).rejects.toBeInstanceOf(AclError);
  });
});

describe("only a rejected credential denies", () => {
  it("throws rather than denying on a malformed whoami response", async () => {
    // A homeserver that answered with garbage has not rejected this token.
    // Denying would cache "invalid token" and tell the user their credentials
    // are bad when the fault was never theirs.
    await expect(
      bridgeWith({
        verifyToken: () => Promise.reject(new AclError("malformed-response", "no user_id")),
      }).canAccess("tok", "b1", "!r:example.org"),
    ).rejects.toBeInstanceOf(AclError);
  });

  it("throws rather than denying on an unexpected error", async () => {
    // A programming error must not masquerade as an authentication failure.
    await expect(
      bridgeWith({
        verifyToken: () => Promise.reject(new TypeError("undefined is not a function")),
      }).canAccess("tok", "b1", "!r:example.org"),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it("does not cache a malformed-response failure", async () => {
    let attempt = 0;
    const bridge = bridgeWith({
      verifyToken: () => {
        attempt += 1;
        return attempt === 1
          ? Promise.reject(new AclError("malformed-response", "no user_id"))
          : Promise.resolve("@alice:example.org");
      },
    });
    await expect(bridge.canAccess("tok", "b1", "!r:example.org")).rejects.toBeInstanceOf(AclError);
    expect((await bridge.canAccess("tok", "b1", "!r:example.org")).allowed).toBe(true);
  });
});

describe("cache scoping", () => {
  it("does not reuse a grant across different rooms", async () => {
    const readBoardRoom = vi.fn((_hs: string, _tok: string, _res: string, roomId: string) =>
      Promise.resolve(roomId === "!allowed:example.org"),
    );
    const bridge = bridgeWith({ readBoardRoom });

    const allowed = await bridge.canAccess("tok", "board-1", "!allowed:example.org");
    expect(allowed.allowed).toBe(true);

    // Same token, same board id, different room. A key of `token:resourceId`
    // would return the first room's grant and hand a non-member full rights.
    const denied = await bridge.canAccess("tok", "board-1", "!other:example.org");
    expect(denied.allowed).toBe(false);
  });

  it("does not reuse a grant across different tokens", async () => {
    const bridge = bridgeWith({
      readPowerLevel: (_hs, token) => Promise.resolve(token === "mod" ? 50 : 0),
      verifyToken: (_hs, token) => Promise.resolve(`@${token}:example.org`),
    });
    expect((await bridge.canAccess("mod", "b1", "!r:example.org")).canManage).toBe(true);
    expect((await bridge.canAccess("member", "b1", "!r:example.org")).canManage).toBe(false);
  });

  it("serves a repeated question from cache", async () => {
    const verifyToken = vi.fn(() => Promise.resolve("@alice:example.org"));
    const bridge = bridgeWith({ verifyToken });
    await bridge.canAccess("tok", "b1", "!r:example.org");
    await bridge.canAccess("tok", "b1", "!r:example.org");
    expect(verifyToken).toHaveBeenCalledTimes(1);
  });

  it("re-checks after invalidate", async () => {
    const verifyToken = vi.fn(() => Promise.resolve("@alice:example.org"));
    const bridge = bridgeWith({ verifyToken });
    await bridge.canAccess("tok", "b1", "!r:example.org");
    bridge.invalidate("tok", "b1", "!r:example.org");
    await bridge.canAccess("tok", "b1", "!r:example.org");
    expect(verifyToken).toHaveBeenCalledTimes(2);
  });
});

describe("grant isolation", () => {
  it("does not let a caller mutate the cached capability set", async () => {
    const bridge = bridgeWith({});
    const first = await bridge.canAccess("tok", "b1", "!r:example.org");
    first.capabilities.delete("edit");

    // The cache holds a live grant object; without a defensive copy one
    // consumer's mutation silently revokes a right for every later caller.
    const second = await bridge.canAccess("tok", "b1", "!r:example.org");
    expect(second.capabilities.has("edit")).toBe(true);
  });
});

describe("canAccessAsUser", () => {
  const BOARD = "board-1";
  const ROOM = "!room:example.org";
  const BOB = "@bob:example.org";

  it("grades another user from the service's own credential", async () => {
    const readPowerLevel = vi.fn().mockResolvedValue(0);
    const grant = await bridgeWith({ readPowerLevel }).canAccessAsUser(BOB, BOARD, ROOM);
    expect(grant).toMatchObject({ allowed: true, lifecycle: "active" });
    expect(grant.capabilities.has("edit")).toBe(true);
    // Graded with the SERVICE's token, about BOB. A socket is revalidated for
    // longer than any user credential should stay in memory.
    expect(readPowerLevel).toHaveBeenCalledWith("https://hs.example.org", "svc-token", ROOM, BOB);
  });

  it("denies a user who is not a member of the owning room", async () => {
    const readBoardLifecycle = vi.fn();
    const grant = await bridgeWith({
      readMembership: () => Promise.resolve(null),
      readBoardLifecycle,
    }).canAccessAsUser(BOB, BOARD, ROOM);
    expect(grant.allowed).toBe(false);
    expect(grant.capabilities.size).toBe(0);
    expect(grant.reason).toMatch(/not a member/i);
    // No lifecycle for a non-member: grading the board first would reveal
    // whether it exists in a room its subject cannot see.
    expect(grant.lifecycle).toBeNull();
    expect(readBoardLifecycle).not.toHaveBeenCalled();
  });

  it("says which non-join membership refused them", async () => {
    const grant = await bridgeWith({
      readMembership: () => Promise.resolve("ban"),
    }).canAccessAsUser(BOB, BOARD, ROOM);
    expect(grant.reason).toMatch(/ban/);
  });

  it("reports the board's lifecycle so archived and deleted differ", async () => {
    // Reported, not enforced. Whether an archived board opens read-only and a
    // deleted one not at all is the relay's policy, and a lifecycle that denied
    // here would be indistinguishable from a board that never existed.
    for (const lifecycle of ["active", "archived", "deleted"] as const) {
      const grant = await bridgeWith({
        readBoardLifecycle: () => Promise.resolve(lifecycle),
      }).canAccessAsUser(BOB, BOARD, ROOM);
      expect(grant).toMatchObject({ allowed: true, lifecycle });
    }
  });

  it("denies when the room holds no such board", async () => {
    const grant = await bridgeWith({
      readBoardLifecycle: () => Promise.resolve(null),
    }).canAccessAsUser(BOB, BOARD, ROOM);
    expect(grant.allowed).toBe(false);
    expect(grant.lifecycle).toBeNull();
    expect(grant.reason).toMatch(/no such board/i);
  });

  it("refuses when the SERVICE cannot read the room", async () => {
    // Not a denial about the user — the service has no answer. Concluding from
    // it would deny everyone in a room the service was merely removed from.
    await expect(
      bridgeWith({
        readMembership: () =>
          Promise.reject(new AclError("unavailable", "Cannot read !room as the service", 403)),
      }).canAccessAsUser(BOB, BOARD, ROOM),
    ).rejects.toThrow(/cannot read/i);
  });

  it("refuses to grade at all without a service token", async () => {
    const bridge = createAclBridge({
      homeserver: "https://hs.example.org",
      ttlMs: 60_000,
      capabilities: CAPS,
      deps: {
        verifyToken: () => Promise.resolve("@alice:example.org"),
        readBoardRoom: () => Promise.resolve(true),
        readPowerLevel: () => Promise.resolve(0),
        readMembership: () => Promise.resolve("join"),
        readBoardLifecycle: () => Promise.resolve("active" as const),
      },
    });
    // No silent fall back to the user's token: there is no user token here,
    // which is the whole reason this method exists.
    await expect(bridge.canAccessAsUser(BOB, BOARD, ROOM)).rejects.toThrow(/service token/i);
  });

  it("gives every caller its own capability set", async () => {
    const bridge = bridgeWith({});
    const first = await bridge.canAccessAsUser(BOB, BOARD, ROOM);
    first.capabilities.delete("edit");
    const second = await bridge.canAccessAsUser(BOB, BOARD, ROOM);
    // The cached grant is handed out repeatedly; one consumer deleting a
    // capability must not revoke it for the next until the entry expires.
    expect(second.capabilities.has("edit")).toBe(true);
    expect(second.lifecycle).toBe("active");
  });

  it("does not answer for a user from another user's cached grade", async () => {
    const readMembership = vi.fn().mockResolvedValueOnce("join").mockResolvedValueOnce(null);
    const bridge = bridgeWith({ readMembership });
    expect((await bridge.canAccessAsUser(BOB, BOARD, ROOM)).allowed).toBe(true);
    expect((await bridge.canAccessAsUser("@eve:example.org", BOARD, ROOM)).allowed).toBe(false);
  });

  it("drops a user's grade without dropping a token's", async () => {
    const readMembership = vi.fn().mockResolvedValue("join");
    const bridge = bridgeWith({ readMembership });
    await bridge.canAccessAsUser(BOB, BOARD, ROOM);
    bridge.invalidateUser(BOB, BOARD, ROOM);
    await bridge.canAccessAsUser(BOB, BOARD, ROOM);
    // A power-level change has to clear the grade of a user whose token this
    // service has never seen, so the two key spaces are separate.
    expect(readMembership).toHaveBeenCalledTimes(2);
  });
});

describe("forced fresh derivation", () => {
  const BOARD = "board-1";
  const ROOM = "!room:example.org";
  const BOB = "@bob:example.org";

  it("re-derives a grade that is already cached", async () => {
    const readMembership = vi.fn().mockResolvedValue("join");
    const bridge = bridgeWith({ readMembership });
    await bridge.canAccessAsUser(BOB, BOARD, ROOM);
    await bridge.canAccessAsUser(BOB, BOARD, ROOM, { fresh: true });
    expect(readMembership).toHaveBeenCalledTimes(2);
  });

  it("still serves the default path from cache", async () => {
    const readMembership = vi.fn().mockResolvedValue("join");
    const bridge = bridgeWith({ readMembership });
    await bridge.canAccessAsUser(BOB, BOARD, ROOM);
    await bridge.canAccessAsUser(BOB, BOARD, ROOM);
    // Opt-in, and it must stay that way: a socket revalidated for as long as it
    // stays open would otherwise re-read room state on every check.
    expect(readMembership).toHaveBeenCalledTimes(1);
    await bridge.canAccessAsUser(BOB, BOARD, ROOM, { fresh: false });
    expect(readMembership).toHaveBeenCalledTimes(1);
  });

  it("starts its own load rather than joining one already in flight", async () => {
    // This is what `invalidateUser` followed by a plain call cannot promise. The
    // load below started before the revocation; joining it would answer from
    // state the homeserver has already discarded, and the caller cannot tell.
    let releaseStale!: (membership: string) => void;
    let releaseOwn!: (membership: string) => void;
    const readMembership = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            releaseStale = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            releaseOwn = resolve;
          }),
      );
    const bridge = bridgeWith({ readMembership });

    const stale = bridge.canAccessAsUser(BOB, BOARD, ROOM);
    const fresh = bridge.canAccessAsUser(BOB, BOARD, ROOM, { fresh: true });
    expect(readMembership).toHaveBeenCalledTimes(2);

    releaseStale("join");
    releaseOwn("leave");
    expect((await stale).allowed).toBe(true);
    expect((await fresh).allowed).toBe(false);

    // And the retired load must not write its grant back afterwards: without the
    // generation bump the revoked `join` lands in the cache after the denial and
    // is served for a full TTL.
    expect((await bridge.canAccessAsUser(BOB, BOARD, ROOM)).allowed).toBe(false);
  });

  it("does not authorise from a grade derived before the revocation (Gate 2)", async () => {
    const readMembership = vi.fn().mockResolvedValue("join");
    const bridge = bridgeWith({ readMembership });
    expect((await bridge.canAccessAsUser(BOB, BOARD, ROOM)).allowed).toBe(true);

    // Rights are revoked upstream. Nothing tells this process, which is the
    // point: the cached grade is wrong and looks exactly like a right one.
    readMembership.mockResolvedValue("leave");

    expect((await bridge.canAccessAsUser(BOB, BOARD, ROOM)).allowed).toBe(true);
    const graded = await bridge.canAccessAsUser(BOB, BOARD, ROOM, { fresh: true });
    expect(graded.allowed).toBe(false);
    expect(graded.reason).toMatch(/leave/);
  });

  it("re-derives a token's grade on the same terms", async () => {
    const verifyToken = vi.fn().mockResolvedValue("@alice:example.org");
    const bridge = bridgeWith({ verifyToken });
    await bridge.canAccess("tok", BOARD, ROOM);
    await bridge.canAccess("tok", BOARD, ROOM);
    expect(verifyToken).toHaveBeenCalledTimes(1);
    await bridge.canAccess("tok", BOARD, ROOM, { fresh: true });
    expect(verifyToken).toHaveBeenCalledTimes(2);
  });

  it("does not drop a neighbouring key's cached grade", async () => {
    // `fresh` invalidates the key it was asked about and nothing else; taking
    // the whole cache down would turn one mutation into a homeserver stampede.
    const readMembership = vi.fn().mockResolvedValue("join");
    const bridge = bridgeWith({ readMembership });
    await bridge.canAccessAsUser(BOB, BOARD, ROOM);
    await bridge.canAccessAsUser("@eve:example.org", BOARD, ROOM);
    await bridge.canAccessAsUser(BOB, BOARD, ROOM, { fresh: true });
    await bridge.canAccessAsUser("@eve:example.org", BOARD, ROOM);
    expect(readMembership).toHaveBeenCalledTimes(3);
  });
});

describe("dependency overrides", () => {
  it("keeps the real reads a caller did not override", async () => {
    // `config.deps ?? defaults` replaced the whole object, so overriding one
    // read left the others undefined — and adding a dependency for a method a
    // consumer never calls broke their build.
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ users_default: 0 }),
    });
    vi.stubGlobal("fetch", fetchImpl);
    try {
      const bridge = createAclBridge({
        homeserver: "https://hs.example.org",
        ttlMs: 60_000,
        capabilities: CAPS,
        deps: { verifyToken: () => Promise.resolve("@alice:example.org") },
      });
      const grant = await bridge.canAccess("tok", "board-1", "!room:example.org");
      expect(grant.allowed).toBe(true);
      // The defaults ran: they are what reaches the homeserver.
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("verifyUserToken", () => {
  it("answers with the token's owner from the configured homeserver", async () => {
    const verifyToken = vi.fn().mockResolvedValue("@alice:example.org");
    const bridge = bridgeWith({ verifyToken });
    expect(await bridge.verifyUserToken("tok")).toBe("@alice:example.org");
    // The SAME homeserver as every other check: a mint verifying against a
    // different server than it grades against would accept identities the
    // grader has never heard of.
    expect(verifyToken).toHaveBeenCalledWith("https://hs.example.org", "tok");
  });

  it("propagates a rejection untouched", async () => {
    const bridge = bridgeWith({
      verifyToken: () => Promise.reject(new AclError("invalid-token", "Invalid token", 401)),
    });
    await expect(bridge.verifyUserToken("bad")).rejects.toMatchObject({ code: "invalid-token" });
  });
});
