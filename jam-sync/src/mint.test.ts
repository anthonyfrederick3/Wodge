import { createMintHandler, type MintDeps, type MintRequest } from "./mint.js";

/**
 * The mint is the only place a Matrix access token reaches this service, and the
 * first point at which a user learns they cannot open a board. Both are what
 * these cases are about.
 */

const BOARD = "!room:agency.gov|abc";
const ALICE = "@alice:agency.gov";
const TOKEN = "user-token";

const handlerWith = (over: Partial<MintDeps> = {}) => {
  const issued: string[] = [];
  const deps: MintDeps = {
    verifyToken: () => Promise.resolve(ALICE),
    canAccessAsUser: () => Promise.resolve({ allowed: true, lifecycle: "active" }),
    // No invite pending, by default — the join-and-retry cases override this.
    joinRoom: () => Promise.resolve(false),
    tickets: {
      issue: (claims) => {
        issued.push(`${claims.userId}@${claims.boardId}`);
        return "ticket-value";
      },
    },
    ...over,
  };
  return { handle: createMintHandler(deps), issued };
};

const post = (over: Partial<MintRequest> = {}): MintRequest => ({
  method: "POST",
  target: "/ticket",
  headers: { authorization: `Bearer ${TOKEN}` },
  body: { boardId: BOARD },
  ...over,
});

describe("POST /ticket", () => {
  it("mints for a caller who may open the board", async () => {
    const { handle, issued } = handlerWith();
    const res = await handle(post());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ticket: "ticket-value" });
    // Named the VERIFIED user, not anything the request claimed.
    expect(issued).toEqual([`${ALICE}@${BOARD}`]);
  });

  it("grades the room the board id names", async () => {
    const canAccessAsUser = vi.fn().mockResolvedValue({ allowed: true, lifecycle: "active" });
    await handlerWith({ canAccessAsUser }).handle(post());
    expect(canAccessAsUser).toHaveBeenCalledWith(ALICE, BOARD, "!room:agency.gov");
  });

  it("refuses without a bearer token", async () => {
    const res = await handlerWith().handle(post({ headers: {} }));
    expect(res.status).toBe(401);
  });

  it("does not accept the token in the query string", async () => {
    // Query strings are logged by proxies, kept in history and forwarded in
    // Referer. Accepting both forms would leave the logged one available to any
    // caller who found it easier, so this is refused rather than ignored.
    const res = await handlerWith().handle(post({ target: `/ticket?token=${TOKEN}`, headers: {} }));
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: expect.stringMatching(/Authorization header/i) });
  });

  it("refuses a query credential even alongside a valid header", async () => {
    // Otherwise a client can keep sending it, and the leak continues while every
    // request succeeds.
    const res = await handlerWith().handle(post({ target: `/ticket?access_token=${TOKEN}` }));
    expect(res.status).toBe(401);
  });

  it("answers 503, not a crash, when the service cannot grade", async () => {
    // The bridge throws when the SERVICE cannot read the room — most ordinarily
    // a room the service was never invited to. Uncaught, that throw escaped the
    // handler as an unhandled rejection and killed the whole relay on the first
    // board opened outside the provisioned room, observed live. 503 because it
    // is not a denial: the reprovision action is the recovery, and a retry after
    // it succeeds.
    const res = await handlerWith({
      canAccessAsUser: () =>
        Promise.reject(
          Object.assign(new Error("Cannot read the room as the service"), {
            code: "unavailable",
          }),
        ),
    }).handle(post());
    expect(res.status).toBe(503);
  });

  it("accepts the pending invite and grades again when the service is not yet in the room", async () => {
    // The enable flow's invite is best-effort and nothing runs a /sync loop to
    // notice it landing — the moment the grade proves the membership is missing
    // IS the notice. Join, then ask again; the user's first open of a
    // freshly-enabled board succeeds instead of 503ing until someone curls.
    const unreadable = Object.assign(new Error("Cannot read the room"), { code: "unavailable" });
    const canAccessAsUser = vi
      .fn()
      .mockRejectedValueOnce(unreadable)
      .mockResolvedValueOnce({ allowed: true, lifecycle: "active" });
    const joinRoom = vi.fn().mockResolvedValue(true);
    const { handle, issued } = handlerWith({ canAccessAsUser, joinRoom });

    const res = await handle(post());

    expect(res.status).toBe(200);
    expect(issued).toEqual([`${ALICE}@${BOARD}`]);
    // The ROOM, not the board id — membership is a room fact.
    expect(joinRoom).toHaveBeenCalledWith("!room:agency.gov");
  });

  it("answers 503 without re-grading when there is no invite to accept", async () => {
    const canAccessAsUser = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("no"), { code: "unavailable" }));
    const joinRoom = vi.fn().mockResolvedValue(false);

    const res = await handlerWith({ canAccessAsUser, joinRoom }).handle(post());

    expect(res.status).toBe(503);
    // A failed join changes nothing — asking again would only double the load
    // on a homeserver that just said no.
    expect(canAccessAsUser).toHaveBeenCalledTimes(1);
  });

  it("answers 503 when the room stays unreadable even after joining", async () => {
    // ONE retry, bounded: join succeeded but the grade still failed (federation
    // lag, a permissions quirk). Not a loop.
    const canAccessAsUser = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("still no"), { code: "unavailable" }));
    const joinRoom = vi.fn().mockResolvedValue(true);

    const res = await handlerWith({ canAccessAsUser, joinRoom }).handle(post());

    expect(res.status).toBe(503);
    expect(canAccessAsUser).toHaveBeenCalledTimes(2);
    expect(joinRoom).toHaveBeenCalledTimes(1);
  });

  it("does not attempt a join when grading succeeds", async () => {
    const joinRoom = vi.fn();
    await handlerWith({ joinRoom }).handle(post());
    expect(joinRoom).not.toHaveBeenCalled();
  });

  it("refuses a board the caller cannot open", async () => {
    // The mint is the first authorisation point. Failing here is how a user
    // learns they cannot open a board, rather than through a socket that closes
    // during the handshake — which any layer in between may render as a network
    // error.
    const res = await handlerWith({
      canAccessAsUser: () => Promise.resolve({ allowed: false, lifecycle: null }),
    }).handle(post());
    expect(res.status).toBe(403);
  });

  it("does not mint for a board it could not grade", async () => {
    const issue = vi.fn();
    const { handle } = handlerWith({
      canAccessAsUser: () => Promise.resolve({ allowed: false, lifecycle: null }),
      tickets: { issue },
    });
    await handle(post());
    expect(issue).not.toHaveBeenCalled();
  });

  it("refuses an invalid access token without grading anything", async () => {
    const canAccessAsUser = vi.fn();
    const rejected = Object.assign(new Error("Invalid token"), { code: "invalid-token" });
    const res = await handlerWith({
      verifyToken: () => Promise.reject(rejected),
      canAccessAsUser,
    }).handle(post());
    expect(res.status).toBe(401);
    // Identity first: grading from an unverified token would probe which rooms
    // exist for anyone holding a string.
    expect(canAccessAsUser).not.toHaveBeenCalled();
  });

  it("does not report an unreachable homeserver as a bad token", async () => {
    // The distinction the ACL bridge exists to preserve, and easy to lose one
    // layer up. A 401 for a 429 tells a user holding a perfectly good token that
    // they are signed out, and the app acts on that by signing them out.
    for (const failure of [
      Object.assign(new Error("429"), { code: "unavailable" }),
      Object.assign(new Error("bad whoami"), { code: "malformed-response" }),
      new Error("socket hang up"),
    ]) {
      const res = await handlerWith({ verifyToken: () => Promise.reject(failure) }).handle(post());
      expect(res.status).toBe(503);
    }
  });

  it("refuses a percent-encoded credential parameter", async () => {
    // A raw-string blocklist misses `?%61ccess_token=`, which standard query
    // parsing decodes to `access_token` — so the credential still reaches proxy
    // logs while the request succeeds.
    const res = await handlerWith().handle(post({ target: "/ticket?%61ccess_token=leaked" }));
    expect(res.status).toBe(401);
  });

  it("refuses any query parameter at all", async () => {
    // The endpoint takes none, and a blocklist of credential-looking names is
    // incomplete by construction — `tok`, `t`, whatever a client invents.
    const res = await handlerWith().handle(post({ target: "/ticket?tok=leaked" }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: expect.stringMatching(/no query parameters/i) });
  });

  it("refuses a body that is not a board id", async () => {
    const { handle } = handlerWith();
    for (const body of [undefined, {}, { boardId: "" }, { boardId: 7 }, [BOARD], "board"]) {
      expect((await handle(post({ body }))).status).toBe(400);
    }
  });

  it("refuses an id that is not a board id", async () => {
    // A board id names the room whose access control applies. One that does not
    // parse is refused rather than guessed at: choosing a boundary would be
    // choosing which room governs the board.
    const { handle } = handlerWith();
    for (const boardId of ["no-separator", "|abc", "!r:agency.gov|", "!r:agency.gov|a|b"]) {
      expect((await handle(post({ body: { boardId } }))).status).toBe(400);
    }
  });

  it("refuses a deleted board and opens an archived one", async () => {
    // Lifecycle policy lives here; the bridge only reports it. Neither branch
    // removes anything stored.
    const deleted = await handlerWith({
      canAccessAsUser: () => Promise.resolve({ allowed: true, lifecycle: "deleted" }),
    }).handle(post());
    expect(deleted.status).toBe(410);

    const archived = await handlerWith({
      canAccessAsUser: () => Promise.resolve({ allowed: true, lifecycle: "archived" }),
    }).handle(post());
    // Read-only is the connection's capability grant to withhold, not the mint's.
    expect(archived.status).toBe(200);
  });

  it("refuses anything but POST", async () => {
    expect((await handlerWith().handle(post({ method: "GET" }))).status).toBe(405);
  });
});
