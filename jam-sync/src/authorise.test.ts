import { createAuthoriser, type AuthoriserBridge } from "./authorise.js";

/**
 * The relay-side grade of one user against one board.
 *
 * The properties under test are the ones a socket depends on: what a denial looks
 * like (always the same shape), what archive and deletion each mean, and that an
 * unanswerable bridge is never dressed up as an answer.
 */

const BOARD = "!r:example.org|b1";
const ALICE = "@alice:example.org";

const build = (
  caps: readonly string[],
  allowed = true,
  lifecycle: string | null = "active",
): ReturnType<typeof createAuthoriser> =>
  createAuthoriser({
    bridge: {
      canAccessAsUser: () => Promise.resolve({ allowed, capabilities: new Set(caps), lifecycle }),
    },
  });

describe("forConnection", () => {
  it("permits writes when edit is granted", async () => {
    expect(await build(["view", "edit"]).forConnection(ALICE, BOARD)).toMatchObject({
      allowed: true,
      canWrite: true,
    });
  });

  it("permits connection but refuses writes without edit", async () => {
    expect(await build(["view", "comment"]).forConnection(ALICE, BOARD)).toMatchObject({
      allowed: true,
      canWrite: false,
    });
  });

  it("denies a non-member entirely", async () => {
    expect(await build([], false).forConnection(ALICE, BOARD)).toMatchObject({
      allowed: false,
      canWrite: false,
      capabilities: [],
    });
  });

  it("derives the room from the board id rather than trusting a parameter", async () => {
    const seen: string[] = [];
    const bridge: AuthoriserBridge = {
      canAccessAsUser: (_user, _board, roomId) => {
        seen.push(roomId);
        return Promise.resolve({
          allowed: true,
          capabilities: new Set(["view"]),
          lifecycle: "active",
        });
      },
    };
    await createAuthoriser({ bridge }).forConnection(ALICE, BOARD);
    // Self-checking: the bridge reads the board's state event IN this room, so a
    // board that does not belong there is simply not found. A separate room field
    // would let a member of one room be graded against a room they merely named.
    expect(seen).toEqual(["!r:example.org"]);
  });

  it("denies a board id carrying no room", async () => {
    expect(await build(["view", "edit"]).forConnection(ALICE, "malformed")).toMatchObject({
      allowed: false,
      canWrite: false,
      capabilities: [],
    });
  });

  it("refuses writes to an archived board while still permitting reads", async () => {
    // Archive is reversible, so the scene stays readable — but a write to an
    // archived board is a change to something the room has retired.
    const grant = await build(["view", "edit"], true, "archived").forConnection(ALICE, BOARD);
    expect(grant).toMatchObject({ allowed: true, canWrite: false });
    // And edit is gone from the CAPABILITIES themselves: the shell renders tools
    // from this array, and leaving edit in it shows tools every use of which this
    // same grant refuses.
    expect(grant.capabilities).not.toContain("edit");
    expect(grant.capabilities).toContain("view");
  });

  it("still allows commenting on an archived board", async () => {
    // Archive retires the DRAWING, not the discussion. Stripping comment as well
    // would silence a thread the room can still see.
    const grant = await build(["view", "comment", "edit"], true, "archived").forConnection(
      ALICE,
      BOARD,
    );
    expect(grant.capabilities).toContain("comment");
  });

  it("treats a lifecycle it does not recognise as read-only", async () => {
    // DEFENCE IN DEPTH, exercised through a fake the production bridge is
    // stricter than: today it maps unknown lifecycles to null and denies before
    // this branch runs, and the catalogue parser refuses the entry — that shared
    // refusal is the version-skew policy. This pins what the relay does if the
    // bridge ever starts preserving unknown strings: read the board, write
    // nothing, because full access would write into a state whose rules this
    // version cannot know.
    const grant = await build(["view", "edit"], true, "frozen").forConnection(ALICE, BOARD);
    expect(grant).toMatchObject({ allowed: true, canWrite: false });
    expect(grant.capabilities).not.toContain("edit");
  });

  it("denies a deleted board outright rather than opening it read-only", async () => {
    // The stored row outlives the deletion by the retention window, which exists
    // to make deletion recoverable. Serving reads from it would turn that window
    // into a way for anyone holding a board id to keep reading deleted content.
    expect(
      await build(["view", "edit"], true, "deleted").forConnection(ALICE, BOARD),
    ).toMatchObject({ allowed: false, capabilities: [] });
  });

  it("returns capabilities as a JSON-safe array, not a Set", async () => {
    // The grant crosses the socket verbatim, and a Set serialises to {} — which
    // downstream reads as "no capabilities" for everyone.
    const grant = await build(["view", "comment"]).forConnection(ALICE, BOARD);
    expect(Array.isArray(grant.capabilities)).toBe(true);
    expect(JSON.parse(JSON.stringify(grant)).capabilities).toEqual(["view", "comment"]);
  });

  it("returns no capabilities on every denial path", async () => {
    // Three independent ways to be denied. If one returned [] and another
    // undefined, roster construction downstream would behave differently
    // depending on WHY access failed — reproducible under only one failure mode.
    expect((await build([], false).forConnection(ALICE, BOARD)).capabilities).toEqual([]);
    expect((await build(["view"]).forConnection(ALICE, "malformed")).capabilities).toEqual([]);
    expect(
      (await build(["view"], true, "deleted").forConnection(ALICE, BOARD)).capabilities,
    ).toEqual([]);
  });

  it("propagates an unavailable bridge rather than reporting a denial", async () => {
    const authoriser = createAuthoriser({
      bridge: {
        canAccessAsUser: () =>
          Promise.reject(
            Object.assign(new Error("Cannot read the room as the service"), {
              code: "unavailable",
            }),
          ),
      },
    });
    // A denial closes the socket for good; an outage leaves it open and asks
    // again. Collapsing them makes every homeserver blip a mass disconnect.
    await expect(authoriser.forConnection(ALICE, BOARD)).rejects.toThrow(/cannot read/i);
  });

  it("does not consult the bridge for an id it can refuse on sight", async () => {
    let asked = 0;
    const bridge: AuthoriserBridge = {
      canAccessAsUser: () => {
        asked += 1;
        return Promise.resolve({ allowed: true, capabilities: new Set(), lifecycle: "active" });
      },
    };
    await createAuthoriser({ bridge }).forConnection(ALICE, "not-a-board-id");
    expect(asked).toBe(0);
  });
});
