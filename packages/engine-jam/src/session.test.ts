import type { JamElement } from "./document.ts";
import { createJamSession, type SessionSocket } from "./session.ts";

/**
 * The live session, against a fake socket at exactly the layer the wire starts.
 *
 * Frames pass through real JSON both ways, because the defect class this suite
 * exists for is serialisation-shaped: a Set that crossed the wire uncoded arrives
 * as `{}` and empties every capability with no error anywhere.
 */

const el = (id: string): JamElement => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  version: 1,
  versionNonce: 1,
  index: `a${id}`,
});

interface FakeSocket extends SessionSocket {
  sent: Record<string, unknown>[];
  emit: (frame: Record<string, unknown>) => void;
  wasClosed: () => boolean;
}

const fakeSocket = (): FakeSocket => {
  let onMessage: ((data: string) => void) | undefined;
  let closed = false;
  const socket: FakeSocket = {
    sent: [],
    send: (data) => {
      socket.sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    close: () => {
      closed = true;
    },
    onMessage: (handler) => {
      onMessage = handler;
    },
    onClose: () => undefined,
    // Through REAL serialisation, like the wire it stands in for.
    emit: (frame) => {
      onMessage?.(JSON.stringify(frame));
    },
    wasClosed: () => closed,
  };
  return socket;
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
};

const opened = async (over: { canWrite?: boolean; capabilities?: string[] } = {}) => {
  const socket = fakeSocket();
  const minted: number[] = [];
  const session = createJamSession({
    url: "ws://relay",
    boardId: "!r:x|b1",
    ticket: () => {
      minted.push(1);
      return Promise.resolve(`ticket-${String(minted.length)}`);
    },
    connect: () => socket,
  });
  await settle();
  socket.emit({
    type: "snapshot",
    elements: [el("seed")],
    canWrite: over.canWrite ?? true,
    capabilities: over.capabilities ?? ["view", "comment", "edit"],
  });
  await session.ready;
  return { socket, session, minted };
};

describe("connecting", () => {
  it("mints a fresh ticket and offers it as a subprotocol, never in the url", async () => {
    const sockets: { url: string; protocols: readonly string[] }[] = [];
    const socket = fakeSocket();
    createJamSession({
      url: "ws://relay",
      boardId: "!r:x|b1",
      ticket: () => Promise.resolve("the-ticket"),
      connect: (url, protocols) => {
        sockets.push({ url, protocols });
        return socket;
      },
    });
    await settle();
    expect(sockets[0]?.url).not.toContain("the-ticket");
    expect(sockets[0]?.protocols).toContain("jam.ticket.the-ticket");
    expect(sockets[0]?.protocols).toContain("jam.v1");
  });

  it("resolves ready with the snapshot the server sent", async () => {
    const { session } = await opened();
    expect(session.scene().map((element) => element.id)).toEqual(["seed"]);
  });

  it("reports the snapshot's grant upward immediately", async () => {
    // Through the SAME path a later grant frame takes: a session that reports
    // its grant only when it changes never reports the first one.
    const socket = fakeSocket();
    const seen: ReadonlySet<string>[] = [];
    const session = createJamSession({
      url: "ws://relay",
      boardId: "!r:x|b1",
      ticket: () => Promise.resolve("t"),
      connect: () => socket,
    });
    session.onGrant((capabilities) => seen.push(capabilities));
    await settle();
    socket.emit({ type: "snapshot", elements: [], canWrite: false, capabilities: ["view"] });
    await session.ready;
    expect(seen.at(-1)?.has("edit")).toBe(false);
    expect(seen.at(-1)?.has("view")).toBe(true);
  });
});

describe("who may write", () => {
  it("takes write capability from the server, not from a client request", async () => {
    const { session } = await opened({ canWrite: false, capabilities: ["view"] });
    expect(session.canWrite()).toBe(false);
  });

  it("does not send when the server refused write capability", async () => {
    // Defence in depth: the server already refuses, and the client must not try.
    const { session, socket } = await opened({ canWrite: false, capabilities: ["view"] });
    expect(session.applyLocal([el("a")])).toBeNull();
    expect(socket.sent.filter((f) => f.type === "update")).toHaveLength(0);
  });

  it("does not send when the SHELL has revoked edit, even if the server allows it", async () => {
    // The two graders read the same facts by different paths at different
    // times. Neither is authoritative alone, so a write needs both — and the
    // shell is the one that knows about a demotion the relay has not re-graded.
    const { session, socket } = await opened({ canWrite: true });
    session.setShellCapabilities(new Set(["view"]));
    expect(session.applyLocal([el("a")])).toBeNull();
    expect(socket.sent.filter((f) => f.type === "update")).toHaveLength(0);
  });

  it("does not send when the shell allows edit but the server has withdrawn it", async () => {
    // The same rule from the other side, and the case a client-only check
    // misses.
    const { session, socket } = await opened({ canWrite: true });
    socket.emit({ type: "grant", canWrite: false, capabilities: ["view"] });
    expect(session.applyLocal([el("a")])).toBeNull();
    expect(socket.sent.filter((f) => f.type === "update")).toHaveLength(0);
  });

  it("sends with an id, and merges its own edit into the scene", async () => {
    const { session, socket } = await opened();
    expect(session.applyLocal([el("mine")])).not.toBeNull();
    const update = socket.sent.find((f) => f.type === "update") as {
      updateId: string;
      elements: JamElement[];
    };
    expect(update.updateId.length).toBeGreaterThan(8);
    expect(session.scene().map((element) => element.id)).toContain("mine");
  });
});

describe("grants", () => {
  it("holds the announced grant for consumers built after ready", async () => {
    // The ordinary flow — create, await ready, then build on top — has already
    // consumed the snapshot by the time any consumer subscribes, and the
    // snapshot is where the first grant was announced. Event-only, every
    // consumer would inherit that race.
    const { session } = await opened({ canWrite: false, capabilities: ["view"] });
    expect(session.grant()?.has("view")).toBe(true);
    expect(session.grant()?.has("edit")).toBe(false);
  });

  it("reports a server grant change upward", async () => {
    // The engine turns this into BoardEvent.capabilities. Without it the shell
    // renders edit tools over a session every write is refused by, and the user
    // discovers the revocation by drawing.
    const { session, socket } = await opened();
    const seen: ReadonlySet<string>[] = [];
    session.onGrant((capabilities) => seen.push(capabilities));
    socket.emit({ type: "grant", canWrite: false, capabilities: ["view"] });
    expect(seen.at(-1)?.has("edit")).toBe(false);
  });
});

describe("the roster boundary", () => {
  it("decodes wire capabilities into a Set exactly once", async () => {
    const { session, socket } = await opened();
    const rosters: { capabilities: ReadonlySet<string> }[][] = [];
    session.onRoster((participants) => rosters.push([...participants]));
    socket.emit({
      type: "roster",
      participants: [
        { userId: "@a:example.org", displayName: "A", capabilities: ["view", "comment"] },
      ],
    });
    const roster = rosters.at(-1) ?? [];
    expect(roster[0]?.capabilities).toBeInstanceOf(Set);
    expect(roster[0]?.capabilities.has("comment")).toBe(true);
  });

  it("tolerates a frame that arrived through real JSON serialisation", async () => {
    // An array on the wire because that is the only shape that survives:
    // JSON.stringify(new Set(...)) is {}.
    const { session, socket } = await opened();
    const rosters: { capabilities: ReadonlySet<string> }[][] = [];
    session.onRoster((participants) => rosters.push([...participants]));
    const wire = JSON.parse(
      JSON.stringify({
        type: "roster",
        participants: [{ userId: "@a:example.org", displayName: "A", capabilities: ["view"] }],
      }),
    ) as Record<string, unknown>;
    socket.emit(wire);
    expect(rosters.at(-1)?.[0]?.capabilities.has("view")).toBe(true);
  });
});

describe("remote updates and acks", () => {
  it("merges a remote update through the shared rules and notifies", async () => {
    const { session, socket } = await opened();
    const scenes: (readonly JamElement[])[] = [];
    session.onRemote((scene) => scenes.push(scene));
    socket.emit({ type: "update", updateId: "u9", elements: [el("theirs")] });
    expect(scenes.at(-1)?.map((element) => element.id)).toEqual(
      expect.arrayContaining(["seed", "theirs"]),
    );
  });

  it("retires a pending update on ack, and keeps it until then", async () => {
    // What a reconnect must resend is exactly what was never acknowledged.
    const { session, socket } = await opened();
    session.applyLocal([el("mine")]);
    expect(session.pendingUpdates()).toHaveLength(1);
    const update = socket.sent.find((f) => f.type === "update") as { updateId: string };
    socket.emit({ type: "ack", updateId: update.updateId });
    expect(session.pendingUpdates()).toHaveLength(0);
  });

  it("retires a rejected update too", async () => {
    // The relay refused it; replaying it on reconnect would be refused again,
    // forever.
    const { session, socket } = await opened();
    session.applyLocal([el("mine")]);
    const update = socket.sent.find((f) => f.type === "update") as { updateId: string };
    socket.emit({ type: "reject", updateId: update.updateId, reason: "no-write-capability" });
    expect(session.pendingUpdates()).toHaveLength(0);
  });
});

describe("cursors", () => {
  it("delivers a peer cursor frame to subscribers", async () => {
    // Engine-internal presence: `presence.ts` consumes this; nothing turns it
    // into a BoardEvent.
    const { session, socket } = await opened();
    const seen: { userId: string; x: number; y: number }[] = [];
    session.onCursor((cursor) => seen.push(cursor));
    socket.emit({ type: "cursor", userId: "@b:example.org", x: 5, y: 6 });
    expect(seen).toEqual([{ userId: "@b:example.org", x: 5, y: 6 }]);
  });

  it("ignores a cursor frame missing its coordinates", async () => {
    // Other clients write these frames; a malformed one must not reach
    // presence as NaN geometry.
    const { session, socket } = await opened();
    const seen: unknown[] = [];
    session.onCursor((cursor) => seen.push(cursor));
    socket.emit({ type: "cursor", userId: "@b:example.org" });
    expect(seen).toHaveLength(0);
  });
});

describe("failure to open", () => {
  it("rejects ready when the mint is refused", async () => {
    // Left pending, a caller awaiting ready to mount the board hangs forever
    // over a mint the relay already refused.
    const session = createJamSession({
      url: "ws://relay",
      boardId: "!r:x|b1",
      ticket: () => Promise.reject(new Error("You cannot open that board")),
      connect: () => fakeSocket(),
    });
    await expect(session.ready).rejects.toThrow(/cannot open/i);
  });

  it("rejects ready when the socket closes before a snapshot", async () => {
    // A native WebSocket's constructor SUCCEEDS on a refused handshake and
    // reports it asynchronously as a close — a 4403, an expired ticket, a dead
    // port all arrive this way, and none of them reach the constructor catch.
    let closeHandler: (() => void) | undefined;
    const socket = fakeSocket();
    const closable: typeof socket = {
      ...socket,
      onClose: (handler) => {
        closeHandler = handler;
      },
    };
    const session = createJamSession({
      url: "ws://relay",
      boardId: "!r:x|b1",
      ticket: () => Promise.resolve("t"),
      connect: () => closable,
    });
    await settle();
    closeHandler?.();
    await expect(session.ready).rejects.toThrow(/closed before a snapshot/i);
  });

  it("rejects ready when the transport constructor throws", async () => {
    const session = createJamSession({
      url: "ws://relay",
      boardId: "!r:x|b1",
      ticket: () => Promise.resolve("t"),
      connect: () => {
        throw new Error("no WebSocket here");
      },
    });
    await expect(session.ready).rejects.toThrow(/no websocket/i);
  });
});

describe("closing", () => {
  it("closes the socket and sends nothing afterwards", async () => {
    // A native WebSocket can throw once closing, and an edit queued into
    // pending here would be replayed by a reconnect that is never coming.
    const { session, socket } = await opened();
    session.close();
    expect(socket.wasClosed()).toBe(true);
    expect(session.applyLocal([el("late")])).toBeNull();
    session.sendCursor(1, 2);
    expect(socket.sent.filter((f) => f.type === "update" || f.type === "cursor")).toHaveLength(0);
    expect(session.pendingUpdates()).toHaveLength(0);
  });

  it("does not open a socket for a session closed while minting", async () => {
    let release: (value: string) => void = () => undefined;
    let opened2 = 0;
    const session = createJamSession({
      url: "ws://relay",
      boardId: "!r:x|b1",
      ticket: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
      connect: () => {
        opened2 += 1;
        return fakeSocket();
      },
    });
    session.close();
    release("late-ticket");
    await settle();
    // A socket opened after close is a connection nobody owns: nothing will
    // close it again, and the relay sees a ghost participant.
    expect(opened2).toBe(0);
  });
});
