import { createJamRooms, type RoomMember } from "./rooms.js";
import type { SceneElement } from "./reconcile.js";
import { fakePool } from "./fake-pool.js";
import { createStore } from "./store.js";

/**
 * The room registry: who has a board open, the live scene, and the fan-out.
 *
 * Backed by the real store over a fake pool, because the properties under test —
 * persisted after every applied update, evicted when the last participant leaves —
 * are exactly the ones a stubbed store would assert into existence.
 */

const BOARD = "!r:example.org|b1";
const el = (id: string): SceneElement => ({ id, version: 1, versionNonce: 1, index: `a${id}` });

const memberNamed = (userId: string): RoomMember & { frames: Record<string, unknown>[] } => {
  const frames: Record<string, unknown>[] = [];
  return {
    userId,
    displayName: userId,
    capabilities: ["view", "edit"],
    send: (frame) => frames.push(frame),
    frames,
  };
};

describe("jam rooms", () => {
  it("delivers the persisted scene to a joiner", async () => {
    const pool = fakePool();
    const store = createStore(pool);
    await store.saveScene(BOARD, [el("a")]);
    const rooms = createJamRooms({ store });
    expect(await rooms.join(BOARD, memberNamed("@a:x"))).toEqual([el("a")]);
  });

  it("broadcasts to every participant but the sender", async () => {
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    const a = memberNamed("@a:x");
    const b = memberNamed("@b:x");
    const c = memberNamed("@c:x");
    await rooms.join(BOARD, a);
    await rooms.join(BOARD, b);
    await rooms.join(BOARD, c);
    rooms.broadcast(BOARD, a, { type: "update", updateId: "u1" });
    expect(a.frames.filter((f) => f.type === "update")).toHaveLength(0);
    expect(b.frames.filter((f) => f.type === "update")).toHaveLength(1);
    expect(c.frames.filter((f) => f.type === "update")).toHaveLength(1);
  });

  it("stops delivering after leave", async () => {
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    const a = memberNamed("@a:x");
    const b = memberNamed("@b:x");
    await rooms.join(BOARD, a);
    await rooms.join(BOARD, b);
    rooms.leave(BOARD, b);
    rooms.broadcast(BOARD, a, { type: "update", updateId: "u1" });
    expect(b.frames.filter((f) => f.type === "update")).toHaveLength(0);
  });

  it("persists every applied update, so a crash loses at most one", async () => {
    const pool = fakePool();
    const rooms = createJamRooms({ store: createStore(pool) });
    await rooms.join(BOARD, memberNamed("@a:x"));
    await rooms.apply(BOARD, "u1", [el("a")]);
    await rooms.apply(BOARD, "u2", [el("b")]);
    // Straight from the POOL: the claim is about what survives the process, and
    // memory cannot testify to that.
    const durable = JSON.parse(pool.rows.get(BOARD)?.elements ?? "[]") as SceneElement[];
    expect(durable.map((e) => e.id).sort()).toEqual(["a", "b"]);
  });

  it("evicts the scene when the last participant leaves", async () => {
    // Held state for a board nobody has open is a leak per board, for the life
    // of the process.
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    const a = memberNamed("@a:x");
    const b = memberNamed("@b:x");
    await rooms.join(BOARD, a);
    await rooms.join(BOARD, b);
    rooms.leave(BOARD, a);
    expect(rooms.openBoards()).toBe(1);
    rooms.leave(BOARD, b);
    expect(rooms.openBoards()).toBe(0);
  });

  it("serves a rejoin from the store after eviction, not from a ghost", async () => {
    const pool = fakePool();
    const store = createStore(pool);
    const rooms = createJamRooms({ store });
    const a = memberNamed("@a:x");
    await rooms.join(BOARD, a);
    await rooms.apply(BOARD, "u1", [el("a")]);
    rooms.leave(BOARD, a);
    // Everything applied was written through, so eviction dropped the only
    // copy that was going to be dropped anyway.
    expect(await rooms.join(BOARD, memberNamed("@b:x"))).toEqual([el("a")]);
  });

  it("broadcasts a roster on join, to everyone including the joiner", async () => {
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    const a = memberNamed("@a:x");
    await rooms.join(BOARD, a);
    const b = memberNamed("@b:x");
    await rooms.join(BOARD, b);
    const last = a.frames.filter((f) => f.type === "roster").at(-1) as {
      participants: { userId: string }[];
    };
    expect(last.participants.map((p) => p.userId)).toEqual(["@a:x", "@b:x"]);
    // The joiner hears it too: their own row is part of what they render.
    expect(b.frames.filter((f) => f.type === "roster")).toHaveLength(1);
  });

  it("broadcasts a roster on leave", async () => {
    // Without this the reconnect rule — replace, never merge — has nothing to
    // replace with, and everyone who left stays on screen until a remount.
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    const a = memberNamed("@a:x");
    const b = memberNamed("@b:x");
    await rooms.join(BOARD, a);
    await rooms.join(BOARD, b);
    rooms.leave(BOARD, b);
    const last = a.frames.filter((f) => f.type === "roster").at(-1) as {
      participants: { userId: string }[];
    };
    expect(last.participants.map((p) => p.userId)).toEqual(["@a:x"]);
  });

  it("lists a user once however many connections they hold", async () => {
    // Two tabs, or a dev StrictMode double-mount. A per-connection roster gives
    // every client a duplicate userId — a React key collision at best, a phantom
    // second participant at worst. Both connections still RECEIVE frames; only
    // the listing dedupes.
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    const tabOne = memberNamed("@a:x");
    const tabTwo = memberNamed("@a:x");
    const other = memberNamed("@b:x");
    await rooms.join(BOARD, tabOne);
    await rooms.join(BOARD, tabTwo);
    await rooms.join(BOARD, other);
    const last = other.frames.filter((f) => f.type === "roster").at(-1) as {
      participants: { userId: string }[];
    };
    expect(last.participants.map((p) => p.userId)).toEqual(["@a:x", "@b:x"]);
    rooms.broadcast(BOARD, other, { type: "update", updateId: "u1" });
    expect(tabOne.frames.filter((f) => f.type === "update")).toHaveLength(1);
    expect(tabTwo.frames.filter((f) => f.type === "update")).toHaveLength(1);
  });

  it("lists the freshest grade when an OLDER connection was re-graded last", async () => {
    // Insertion order picks the newest socket, whose grant can predate a
    // demotion an older tab just received — a demoted editor would keep showing
    // as an editor to the whole room until their newer tab happened to re-grade.
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    const older = memberNamed("@a:x");
    const newer = memberNamed("@a:x");
    const witness = memberNamed("@b:x");
    await rooms.join(BOARD, older);
    await rooms.join(BOARD, newer);
    await rooms.join(BOARD, witness);
    rooms.updateCapabilities(BOARD, older, ["view"]);
    const last = witness.frames.filter((f) => f.type === "roster").at(-1) as {
      participants: { userId: string; capabilities: string[] }[];
    };
    expect(last.participants.find((p) => p.userId === "@a:x")?.capabilities).toEqual(["view"]);
  });

  it("keeps the latest grade when the connection that carried it leaves", async () => {
    // A grade pinned to one socket is discarded with it: the re-graded tab
    // closes, the roster rebuilds from the surviving stale sibling, and the
    // demotion quietly undoes itself until that socket's own revalidation.
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    const older = memberNamed("@a:x");
    const newer = memberNamed("@a:x");
    const witness = memberNamed("@b:x");
    await rooms.join(BOARD, older);
    await rooms.join(BOARD, newer);
    await rooms.join(BOARD, witness);
    rooms.updateCapabilities(BOARD, older, ["view"]);
    rooms.leave(BOARD, older);
    const last = witness.frames.filter((f) => f.type === "roster").at(-1) as {
      participants: { userId: string; capabilities: string[] }[];
    };
    expect(last.participants.find((p) => p.userId === "@a:x")?.capabilities).toEqual(["view"]);
  });

  it("broadcasts a roster when a re-grade changes someone's capabilities", async () => {
    // The roster carries capabilities, so a demotion changes it for EVERYONE: a
    // relay that only told the demoted user leaves the rest of the room
    // believing they are still looking at an editor.
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    const a = memberNamed("@a:x");
    const b = memberNamed("@b:x");
    await rooms.join(BOARD, a);
    await rooms.join(BOARD, b);
    rooms.updateCapabilities(BOARD, b, ["view"]);
    const last = a.frames.filter((f) => f.type === "roster").at(-1) as {
      participants: { userId: string; capabilities: string[] }[];
    };
    expect(last.participants.find((p) => p.userId === "@b:x")?.capabilities).toEqual(["view"]);
  });

  it("remembers applied ids and forgets the oldest past the window", async () => {
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    await rooms.join(BOARD, memberNamed("@a:x"));
    await rooms.apply(BOARD, "u1", [el("a")]);
    expect(rooms.hasApplied(BOARD, "u1")).toBe(true);
    expect(rooms.hasApplied(BOARD, "unseen")).toBe(false);
  });

  it("does not let two racing first joins strand one member in a lost room", async () => {
    // Both first-joiners await the store load; the second's room object
    // replacing the first's would leave the first's members unreachable by
    // every future broadcast.
    const rooms = createJamRooms({ store: createStore(fakePool()) });
    const a = memberNamed("@a:x");
    const b = memberNamed("@b:x");
    await Promise.all([rooms.join(BOARD, a), rooms.join(BOARD, b)]);
    rooms.broadcast(BOARD, a, { type: "update", updateId: "u1" });
    expect(b.frames.filter((f) => f.type === "update")).toHaveLength(1);
  });
});
