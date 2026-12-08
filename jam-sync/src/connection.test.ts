import { handleConnection, SELECTED_PROTOCOL, type JamSocket } from "./connection.js";
import type { ConnectionGrant } from "./authorise.js";
import { createJamRooms } from "./rooms.js";
import type { SceneElement } from "./reconcile.js";
import { fakePool } from "./fake-pool.js";
import { createStore } from "./store.js";
import { createTickets } from "./ticket.js";

/**
 * One socket's life, against the real rooms, the real store (fake pool) and the
 * real ticket signer — the fakes stop at the pool and the bridge, which is where
 * the outside world actually starts.
 */

const BOARD = "!r:example.org|b1";
const el = (id: string): SceneElement => ({ id, version: 1, versionNonce: 1, index: `a${id}` });

const writer = (): ConnectionGrant => ({
  allowed: true,
  canWrite: true,
  capabilities: ["view", "edit"],
  lifecycle: "active",
});
const viewer = (): ConnectionGrant => ({
  allowed: true,
  canWrite: false,
  capabilities: ["view"],
  lifecycle: "active",
});
const denied = (): ConnectionGrant => ({
  allowed: false,
  canWrite: false,
  capabilities: [],
  lifecycle: null,
  reason: "Not a member of the owning room",
});

interface FakeSocket extends JamSocket {
  sent: Record<string, unknown>[];
  closed: { code: number; reason: string } | null;
  receive: (frame: Record<string, unknown>) => void;
  dropped: () => void;
}

const fakeSocket = (): FakeSocket => {
  let onMessage: ((data: string) => void) | undefined;
  let onClose: (() => void) | undefined;
  const socket: FakeSocket = {
    sent: [],
    closed: null,
    send: (data) => {
      socket.sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    close: (code, reason) => {
      socket.closed = { code, reason };
    },
    onMessage: (handler) => {
      onMessage = handler;
    },
    onClose: (handler) => {
      onClose = handler;
    },
    receive: (frame) => {
      onMessage?.(JSON.stringify(frame));
    },
    dropped: () => {
      onClose?.();
    },
  };
  return socket;
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

/** A whole relay in miniature, everything real but the pool and the bridge. */
const harness = (grantFor: () => ConnectionGrant | Promise<ConnectionGrant>) => {
  const pool = fakePool();
  const store = createStore(pool);
  const rooms = createJamRooms({ store });
  const tickets = createTickets({ ttlMs: 30_000 });
  const timers: { handler: () => void; ms: number }[] = [];
  const authoriser = {
    forConnection: async (_userId: string, _boardId: string) => grantFor(),
  };

  const connect = async (
    userId: string,
    over: { board?: string; ticket?: string | null; revalidateMs?: number } = {},
  ): Promise<FakeSocket> => {
    const board = over.board ?? BOARD;
    const ticket =
      over.ticket === undefined ? tickets.issue({ userId, boardId: board }) : over.ticket;
    const socket = fakeSocket();
    await handleConnection(
      socket,
      {
        url: `/?board=${encodeURIComponent(board)}`,
        protocols:
          ticket === null ? [SELECTED_PROTOCOL] : [SELECTED_PROTOCOL, `jam.ticket.${ticket}`],
      },
      {
        rooms,
        authoriser,
        tickets,
        ...(over.revalidateMs === undefined ? {} : { revalidateMs: over.revalidateMs }),
        setInterval: (handler, ms) => {
          timers.push({ handler: handler as () => void, ms });
          return timers.length - 1;
        },
        clearInterval: () => undefined,
      },
    );
    return socket;
  };

  const tick = async (): Promise<void> => {
    for (const timer of [...timers]) timer.handler();
    await settle();
  };

  return { pool, store, rooms, tickets, connect, tick };
};

describe("the handshake", () => {
  it("closes 4400 when board or credential is missing, before authorising", async () => {
    let asked = 0;
    const { connect } = harness(() => {
      asked += 1;
      return writer();
    });
    const noTicket = await connect("@a:x", { ticket: null });
    expect(noTicket.closed?.code).toBe(4400);

    const noBoard = fakeSocket();
    await handleConnection(
      noBoard,
      { url: "/", protocols: ["jam.ticket.something"] },
      {
        rooms: createJamRooms({ store: createStore(fakePool()) }),
        authoriser: {
          forConnection: () => {
            asked += 1;
            return Promise.resolve(writer());
          },
        },
        tickets: createTickets({ ttlMs: 1000 }),
      },
    );
    expect(noBoard.closed?.code).toBe(4400);
    // BEFORE the bridge, deliberately: an unauthenticated request must not
    // reach it at all, or an unauthenticated caller can probe it for timing.
    expect(asked).toBe(0);
  });

  it("refuses a ticket minted for another board", async () => {
    const { tickets, connect } = harness(writer);
    const foreign = tickets.issue({ userId: "@a:x", boardId: "!other:example.org|b9" });
    const socket = await connect("@a:x", { ticket: foreign });
    expect(socket.closed?.code).toBe(4401);
  });

  it("refuses a spent ticket", async () => {
    const { tickets, connect } = harness(writer);
    const ticket = tickets.issue({ userId: "@a:x", boardId: BOARD });
    await connect("@a:x", { ticket });
    const replayed = await connect("@a:x", { ticket });
    expect(replayed.closed?.code).toBe(4401);
  });

  it("closes 4403 with the grant's reason when denied", async () => {
    const { connect } = harness(denied);
    const socket = await connect("@a:x");
    expect(socket.closed?.code).toBe(4403);
    expect(socket.closed?.reason).toMatch(/not a member/i);
  });

  it("closes retryably when authorisation cannot be asked", async () => {
    // A connection ATTEMPT with no answer is "try again", never a grant
    // invented from silence — and never a definite denial either.
    const { connect } = harness(() => Promise.reject(new Error("homeserver down")));
    const socket = await connect("@a:x");
    expect(socket.closed?.code).toBe(1013);
  });

  it("sends a snapshot carrying the server's full grant, not just canWrite", async () => {
    // The engine's grant starts UNCONSTRAINED, and a grant frame is only sent
    // on CHANGE — so connection is the one moment this must be complete, or an
    // unchanged viewer grant shows edit tools indefinitely.
    const { connect } = harness(viewer);
    const socket = await connect("@a:x");
    expect(socket.sent[0]).toMatchObject({
      type: "snapshot",
      canWrite: false,
      capabilities: ["view"],
    });
  });
});

describe("updates", () => {
  it("persists, then broadcasts, then acknowledges", async () => {
    const order: string[] = [];
    const { rooms, connect } = harness(writer);
    const applyBefore = rooms.apply.bind(rooms);
    rooms.apply = async (boardId, updateId, incoming) => {
      await applyBefore(boardId, updateId, incoming);
      order.push("save");
    };
    const other = await connect("@b:x");
    const otherSend = other.sent;
    const observer = new Proxy(otherSend, {
      get: (target, prop) => Reflect.get(target, prop),
    });
    void observer;
    const socket = await connect("@a:x");
    const sentPush = socket.sent.push.bind(socket.sent);
    socket.sent.push = (frame: Record<string, unknown>) => {
      if (frame.type === "ack") order.push("ack");
      return sentPush(frame);
    };
    otherSend.push = ((original) =>
      ((frame: Record<string, unknown>) => {
        if (frame.type === "update") order.push("broadcast");
        return original(frame);
      }) as typeof otherSend.push)(otherSend.push.bind(otherSend));

    socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
    await settle();

    // That order and no other: an ack is the client's permission to stop
    // holding the edit, so acking before the row is written means a crash loses
    // work the sender was told is safe; broadcasting before persisting shows
    // everyone an edit that may not survive.
    expect(order).toEqual(["save", "broadcast", "ack"]);
  });

  it("rejects rather than acknowledging when persistence fails", async () => {
    // An ack the store did not earn is the worst frame this relay can send: the
    // client retires the edit and nothing holds it anywhere.
    const { pool, connect } = harness(writer);
    const socket = await connect("@a:x");
    pool.failNextWrite();
    socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
    await settle();
    expect(socket.sent).toContainEqual({ type: "reject", updateId: "u1", reason: "not-persisted" });
    expect(socket.sent.filter((f) => f.type === "ack")).toHaveLength(0);
  });

  it("rejects an update from a connection without write capability", async () => {
    // The client already refuses to send this; enforcement here is what makes
    // that a convenience rather than the control. REJECTED rather than dropped:
    // a silent drop leaves the sender holding an edit forever.
    const { connect, pool } = harness(viewer);
    const socket = await connect("@a:x");
    socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
    await settle();
    expect(socket.sent).toContainEqual({
      type: "reject",
      updateId: "u1",
      reason: "no-write-capability",
    });
    // The join's placeholder row exists (revision 0, no scene) — what this case
    // forbids is a SCENE write.
    expect(pool.rows.get(BOARD)?.revision).toBe(0);
    expect(pool.rows.get(BOARD)?.elements).toBe("[]");
  });

  it("applies nothing for an update carrying no id", async () => {
    // An unidentified update can be neither acknowledged nor retired: no frame
    // can be addressed to it, so the sender would wait forever either way.
    const { connect, pool } = harness(writer);
    const socket = await connect("@a:x");
    socket.receive({ type: "update", elements: [el("a")] });
    await settle();
    // The join's placeholder row exists (revision 0, no scene) — what this case
    // forbids is a SCENE write.
    expect(pool.rows.get(BOARD)?.revision).toBe(0);
    expect(pool.rows.get(BOARD)?.elements).toBe("[]");
    expect(socket.sent.filter((f) => f.type === "ack" || f.type === "reject")).toHaveLength(0);
  });

  it("acknowledges a replayed update without applying or rebroadcasting it", async () => {
    const { rooms, connect, pool } = harness(writer);
    const other = await connect("@b:x");
    const socket = await connect("@a:x");
    socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
    await settle();
    const revisionAfter = pool.rows.get(BOARD)?.revision;
    const castsAfter = other.sent.filter((f) => f.type === "update").length;

    // The ack was lost, so the client resent — the ordinary consequence of
    // acknowledging at all: a client that retires on ack MUST resend what it
    // never heard about.
    socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
    await settle();

    expect(socket.sent.filter((f) => f.type === "ack" && f.updateId === "u1")).toHaveLength(2);
    expect(pool.rows.get(BOARD)?.revision).toBe(revisionAfter);
    expect(other.sent.filter((f) => f.type === "update")).toHaveLength(castsAfter);
    void rooms;
  });

  it("remembers ids across a reconnect of the same board", async () => {
    // The dedupe cannot live on the connection: a replay arrives on a NEW
    // socket by definition, because the old one is what dropped.
    const { connect, pool } = harness(writer);
    const keeper = await connect("@keeper:x");
    void keeper;
    const socket = await connect("@a:x");
    socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
    await settle();
    const revisionAfter = pool.rows.get(BOARD)?.revision;
    socket.dropped();

    const revived = await connect("@a:x");
    revived.receive({ type: "update", updateId: "u1", elements: [el("a")] });
    await settle();
    expect(revived.sent).toContainEqual({ type: "ack", updateId: "u1" });
    expect(pool.rows.get(BOARD)?.revision).toBe(revisionAfter);
  });

  it("relays cursors without persisting them", async () => {
    // Cursors are presence, not document: persisted, every mouse move writes,
    // and a stored scene carries a dead cursor.
    const { connect, pool } = harness(writer);
    const other = await connect("@b:x");
    const socket = await connect("@a:x");
    socket.receive({ type: "cursor", x: 10, y: 20 });
    await settle();
    expect(other.sent).toContainEqual({ type: "cursor", x: 10, y: 20, userId: "@a:x" });
    // The join's placeholder row exists (revision 0, no scene) — what this case
    // forbids is a SCENE write.
    expect(pool.rows.get(BOARD)?.revision).toBe(0);
    expect(pool.rows.get(BOARD)?.elements).toBe("[]");
  });
});

describe("re-grading a live connection", () => {
  const REVALIDATE_MS = 60_000;

  it("sends a grant frame when the answer changes, and tells the room", async () => {
    const grants = [writer(), viewer()];
    const { connect, tick } = harness(() => grants.shift() ?? viewer());
    const socket = await connect("@a:x", { revalidateMs: REVALIDATE_MS });
    await tick();
    // Bounded revocation: the demotion took effect on the live socket, not at
    // the next connect.
    expect(socket.sent.filter((f) => f.type === "grant")).toEqual([
      { type: "grant", canWrite: false, capabilities: ["view"] },
    ]);
    const roster = socket.sent.filter((f) => f.type === "roster").at(-1) as {
      participants: { capabilities: string[] }[];
    };
    expect(roster.participants[0]?.capabilities).toEqual(["view"]);
  });

  it("sends no grant frame when the answer has not changed", async () => {
    // Re-announcing an unchanged grant every interval leaves the client unable
    // to tell a real revocation from noise.
    const { connect, tick } = harness(writer);
    const socket = await connect("@a:x", { revalidateMs: REVALIDATE_MS });
    await tick();
    await tick();
    expect(socket.sent.filter((f) => f.type === "grant")).toHaveLength(0);
  });

  it("refuses writes once authorisation is stale, without changing the grant", async () => {
    // A LIVE socket first: the connection is established and writing before
    // staleness means anything.
    let answers = 0;
    const { connect, tick } = harness(() => {
      answers += 1;
      if (answers === 1) return writer();
      throw new Error("homeserver down");
    });
    const socket = await connect("@a:x", { revalidateMs: REVALIDATE_MS });
    socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
    await settle();
    expect(socket.sent).toContainEqual({ type: "ack", updateId: "u1" });

    await tick();
    await tick();
    await tick();
    socket.receive({ type: "update", updateId: "u2", elements: [el("b")] });
    await settle();

    // A revoked user writing through an outage is the failure that matters. A
    // viewer briefly shown tools whose writes are refused is not — so the GRANT
    // is unchanged and the client keeps displaying what it had, while the write
    // itself is refused and said so.
    expect(socket.sent.filter((f) => f.type === "grant")).toHaveLength(0);
    expect(socket.sent).toContainEqual({
      type: "reject",
      updateId: "u2",
      reason: "authorisation-stale",
    });
  });

  it("closes the socket when a re-grade denies access outright", async () => {
    // Narrowing is not enough here: this user was removed from the room, so
    // they have lost READ access, and a still-joined socket goes on delivering
    // scene broadcasts, rosters and cursors to them.
    let answers = 0;
    const { connect, tick, rooms } = harness(() => {
      answers += 1;
      return answers === 1 ? writer() : denied();
    });
    const socket = await connect("@a:x", { revalidateMs: REVALIDATE_MS });
    await tick();
    expect(socket.closed?.code).toBe(4403);
    expect(rooms.roster(BOARD)).toHaveLength(0);
  });

  it("closes the socket after repeated authorisation failures", async () => {
    // Refusing writes indefinitely against a bridge that never recovers leaves
    // a session that looks alive and can do nothing.
    let answers = 0;
    const { connect, tick } = harness(() => {
      answers += 1;
      if (answers === 1) return writer();
      throw new Error("homeserver down");
    });
    const socket = await connect("@a:x", { revalidateMs: REVALIDATE_MS });
    for (let i = 0; i < 10; i += 1) await tick();
    expect(socket.closed?.code).toBe(1013);
  });
});

describe("snapshots over the wire", () => {
  it("takes a snapshot and hands back its id", async () => {
    const { connect } = harness(writer);
    const socket = await connect("@a:x");
    socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
    await settle();
    socket.receive({ type: "snapshot-take", requestId: "r1" });
    await settle();
    const taken = socket.sent.find((f) => f.type === "snapshot-taken") as {
      snapshotId: string;
    };
    expect(taken.snapshotId.length).toBeGreaterThan(8);
  });

  it("loads a snapshot back by id, without writing the board", async () => {
    const { connect } = harness(writer);
    const other = await connect("@b:x");
    const socket = await connect("@a:x");
    socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
    await settle();
    socket.receive({ type: "snapshot-take", requestId: "r1" });
    await settle();
    const { snapshotId } = socket.sent.find((f) => f.type === "snapshot-taken") as {
      snapshotId: string;
    };
    socket.receive({ type: "update", updateId: "u2", elements: [el("b")] });
    await settle();

    socket.receive({ type: "snapshot-restore", requestId: "r2", snapshotId });
    await settle();
    const scene = socket.sent.find((f) => f.type === "snapshot-scene") as {
      elements: { id: string }[];
    };
    // The scene as it WAS: the later edit does not reach it.
    expect(scene.elements.map((element) => element.id)).toEqual(["a"]);
    // A restore is a READ. Applying it is a write through the same capability
    // check as any other; the relay overwrites nothing and broadcasts nothing.
    expect(other.sent.filter((f) => f.type === "snapshot-scene")).toHaveLength(0);
    const updates = other.sent.filter((f) => f.type === "update");
    expect(updates).toHaveLength(2);
  });

  it("refuses a snapshot id belonging to another board", async () => {
    // Otherwise a viewer of one board reads any scene whose id they can guess —
    // and absent and foreign give ONE answer, or the difference itself probes
    // which ids exist.
    const { connect } = harness(writer);
    const here = await connect("@a:x");
    const OTHER = "!r:example.org|b2";
    const there = await connect("@b:x", { board: OTHER });
    there.receive({ type: "update", updateId: "u1", elements: [el("secret")] });
    await settle();
    there.receive({ type: "snapshot-take", requestId: "r1" });
    await settle();
    const { snapshotId } = there.sent.find((f) => f.type === "snapshot-taken") as {
      snapshotId: string;
    };

    here.receive({ type: "snapshot-restore", requestId: "r9", snapshotId });
    await settle();
    expect(here.sent.find((f) => f.type === "snapshot-error")).toMatchObject({
      requestId: "r9",
      reason: "unknown-snapshot",
    });
    here.receive({ type: "snapshot-restore", requestId: "r10", snapshotId: "never-existed" });
    await settle();
    expect(here.sent.find((f) => f.requestId === "r10")).toMatchObject({
      reason: "unknown-snapshot",
    });
  });

  it("snapshots a board nobody has drawn on yet", async () => {
    const { connect } = harness(writer);
    const socket = await connect("@a:x");
    socket.receive({ type: "snapshot-take", requestId: "r1" });
    await settle();
    expect(socket.sent.find((f) => f.type === "snapshot-taken")).toBeDefined();
  });
});

describe("a database that is down", () => {
  it("closes retryably instead of crashing the process", async () => {
    // The first join loads the scene, so this is where an unavailable Postgres
    // surfaces — and an escaped rejection is an UNHANDLED one, which in Node
    // terminates the whole relay over one socket's bad luck.
    const pool = fakePool();
    const store = createStore(pool);
    const rooms = createJamRooms({ store });
    const tickets = createTickets({ ttlMs: 30_000 });
    const broken = {
      ...pool,
      query: () => Promise.reject(new Error("connection refused")),
    };
    void broken;
    const failingRooms = {
      ...rooms,
      join: () => Promise.reject(new Error("connection refused")),
    };
    const socket = fakeSocket();
    const ticket = tickets.issue({ userId: "@a:x", boardId: BOARD });
    await handleConnection(
      socket,
      { url: `/?board=${encodeURIComponent(BOARD)}`, protocols: [`jam.ticket.${ticket}`] },
      {
        rooms: failingRooms,
        authoriser: { forConnection: () => Promise.resolve(writer()) },
        tickets,
      },
    );
    expect(socket.closed?.code).toBe(1013);
  });
});

describe("the roster after a sibling's demotion", () => {
  it("is corrected by a survivor's revalidation even when its own grant is unchanged", async () => {
    // A departed sibling's demotion rewrote this member's roster row; the
    // survivor's next answer says edit — unchanged relative to its private
    // grant, so no grant frame — and that answer is exactly what must put the
    // roster right. Gating the room update on grantChanged left it demoted
    // until reconnect.
    const { connect, tick, rooms } = harness(writer);
    const witness = await connect("@w:x", { revalidateMs: 60_000 });
    void witness;
    const socket = await connect("@a:x", { revalidateMs: 60_000 });
    void socket;
    const member = rooms.roster(BOARD).find((m) => m.userId === "@a:x");
    expect(member).toBeDefined();
    if (member === undefined) return;
    // The sibling-propagation path, as a departed re-graded tab leaves it.
    rooms.updateCapabilities(BOARD, member, ["view"]);
    await tick();
    const last = witness.sent.filter((f) => f.type === "roster").at(-1) as {
      participants: { userId: string; capabilities: string[] }[];
    };
    expect(last.participants.find((p) => p.userId === "@a:x")?.capabilities).toEqual([
      "view",
      "edit",
    ]);
  });

  it("does not re-announce an unchanged roster every interval", async () => {
    const { connect, tick } = harness(writer);
    const socket = await connect("@a:x", { revalidateMs: 60_000 });
    const before = socket.sent.filter((f) => f.type === "roster").length;
    await tick();
    await tick();
    expect(socket.sent.filter((f) => f.type === "roster")).toHaveLength(before);
  });
});

describe("leaving", () => {
  it("leaves the room when the socket closes", async () => {
    const { connect, rooms } = harness(writer);
    const socket = await connect("@a:x");
    expect(rooms.roster(BOARD)).toHaveLength(1);
    socket.dropped();
    expect(rooms.roster(BOARD)).toHaveLength(0);
  });
});
