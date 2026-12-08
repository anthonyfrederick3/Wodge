import type { CapabilitySet, Participant } from "@board-kit/contracts";
import type { JamElement } from "./document.ts";
import { createLiveDocument } from "./live-document.ts";
import { createJamSession, type SessionSocket } from "./session.ts";

/**
 * The adapter, over the REAL session and a fake socket.
 *
 * Deliberately not a fake session: the behaviour under test is the chain — an
 * ack frame on the wire resolving a commit promise — and a fake session would
 * prove only that the adapter believes whatever it is told.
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
  drop: () => void;
  wasClosed: () => boolean;
}

const fakeSocket = (): FakeSocket => {
  let onMessage: ((data: string) => void) | undefined;
  let onClose: (() => void) | undefined;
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
    onClose: (handler) => {
      onClose = handler;
    },
    emit: (frame) => {
      onMessage?.(JSON.stringify(frame));
    },
    drop: () => {
      onClose?.();
    },
    wasClosed: () => closed,
  };
  return socket;
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
};

const latest = <T>(items: readonly T[]): T => {
  const item = items.at(-1);
  if (item === undefined) throw new Error("Expected at least one item");
  return item;
};

const sentUpdateId = (socket: FakeSocket): string =>
  (latest(socket.sent.filter((f) => f.type === "update")) as { updateId: string }).updateId;

const opened = async (over: { canWrite?: boolean; capabilities?: string[] } = {}) => {
  const sockets: FakeSocket[] = [];
  const waits: (() => void)[] = [];
  const session = createJamSession({
    url: "ws://relay",
    boardId: "!r:x|b1",
    ticket: () => Promise.resolve(`ticket-${String(sockets.length + 1)}`),
    connect: () => {
      const socket = fakeSocket();
      sockets.push(socket);
      return socket;
    },
    wait: (_ms, fn) => {
      waits.push(fn);
      return () => undefined;
    },
    random: () => 1,
  });
  await settle();
  const socket = latest(sockets);
  socket.emit({
    type: "snapshot",
    elements: [el("seed")],
    canWrite: over.canWrite ?? true,
    capabilities: over.capabilities ?? ["view", "comment", "edit"],
  });
  await session.ready;
  const document = createLiveDocument(session);
  return { session, document, socket, sockets, waits };
};

describe("the saved boundary", () => {
  it("resolves a commit only when the relay acknowledges it", async () => {
    const { document, socket } = await opened();
    let saved = false;
    const commit = document.commit([el("a")]).then(() => {
      saved = true;
    });
    await settle();
    // Resolving on send would report `saved` for an edit still in flight, and a
    // disconnect would lose work the user was told was safe.
    expect(saved).toBe(false);

    socket.emit({ type: "ack", updateId: sentUpdateId(socket) });
    await commit;
    expect(saved).toBe(true);
  });

  it("rejects a commit the relay refused, with its reason", async () => {
    const { document, socket } = await opened();
    const commit = document.commit([el("a")]);
    const outcome = expect(commit).rejects.toThrow(/no-write-capability/);
    socket.emit({
      type: "reject",
      updateId: sentUpdateId(socket),
      reason: "no-write-capability",
    });
    await outcome;
  });

  it("rejects immediately when the session refuses the edit", async () => {
    // The engine's `.catch` keeps the board dirty, which is the truth: nothing
    // holds this edit, and nothing is going to.
    const { document } = await opened({ canWrite: false, capabilities: ["view"] });
    await expect(document.commit([el("a")])).rejects.toThrow(/refused/i);
  });

  it("holds a commit across a reconnect and resolves it on the replayed ack", async () => {
    const { document, socket, sockets, waits } = await opened();
    socket.drop();
    let saved = false;
    const commit = document.commit([el("a")]).then(() => {
      saved = true;
    });
    latest(waits)();
    await settle();
    const next = latest(sockets);
    next.emit({ type: "snapshot", elements: [], canWrite: true, capabilities: ["view", "edit"] });
    await settle();
    expect(saved).toBe(false);

    // The replay carries the SAME updateId, and its ack is what finally makes
    // "saved" true — after the gap, not before it.
    next.emit({ type: "ack", updateId: sentUpdateId(next) });
    await commit;
    expect(saved).toBe(true);
  });

  it("rejects a commit discarded by a reconnect that revoked write", async () => {
    const { document, socket, sockets, waits } = await opened();
    socket.drop();
    const commit = document.commit([el("a")]);
    const outcome = expect(commit).rejects.toThrow(/write-capability-revoked/);
    latest(waits)();
    await settle();
    latest(sockets).emit({
      type: "snapshot",
      elements: [],
      canWrite: false,
      capabilities: ["view"],
    });
    await outcome;
  });

  it("rejects commits still in flight when the session closes", async () => {
    // Left pending, the engine would wait forever on an answer no socket is
    // going to deliver, and the shell would show dirty with no way out.
    const { document } = await opened();
    const commit = document.commit([el("a")]);
    const outcome = expect(commit).rejects.toThrow(/closed/i);
    document.close();
    await outcome;
  });
});

describe("the grant, without a snapshot getter", () => {
  it("delivers the held grant to a subscriber that arrived after it was announced", async () => {
    // The port carries the grant as an EVENT with nothing to poll, and the
    // session announced its snapshot grant before this adapter had any
    // subscriber. The adapter subscribes at construction and replays the held
    // grant, so the one report that matters most cannot fall between mount
    // steps.
    const { document } = await opened({ canWrite: false, capabilities: ["view"] });
    const seen: CapabilitySet[] = [];
    document.onCapabilities?.((capabilities) => seen.push(capabilities));
    expect(latest(seen).has("view")).toBe(true);
    expect(latest(seen).has("edit")).toBe(false);
  });

  it("keeps reporting later grant changes", async () => {
    const { document, socket } = await opened();
    const seen: CapabilitySet[] = [];
    document.onCapabilities?.((capabilities) => seen.push(capabilities));
    socket.emit({ type: "grant", canWrite: false, capabilities: ["view"] });
    expect(latest(seen).has("edit")).toBe(false);
  });

  it("filters wire strings down to capabilities the contract names", async () => {
    // The session hands up ReadonlySet<string> because the wire is untrusted;
    // the contract promises CapabilitySet. This adapter is where the narrowing
    // happens — by filtering, not asserting.
    const { document } = await opened({ capabilities: ["view", "sudo"] });
    const seen: CapabilitySet[] = [];
    document.onCapabilities?.((capabilities) => seen.push(capabilities));
    expect(latest(seen).has("view")).toBe(true);
    expect([...latest(seen)]).not.toContain("sudo");
  });
});

describe("document projection", () => {
  it("projects the scene, remote changes, and the roster from the session", async () => {
    const { document, socket } = await opened();
    expect(document.elements().map((element) => element.id)).toEqual(["seed"]);

    const scenes: (readonly JamElement[])[] = [];
    document.onElements((elements) => scenes.push(elements));
    socket.emit({ type: "update", updateId: "u9", elements: [el("theirs")] });
    expect(latest(scenes).map((element) => element.id)).toContain("theirs");

    const rosters: (readonly Participant[])[] = [];
    document.onParticipants((participants) => rosters.push(participants));
    socket.emit({
      type: "roster",
      participants: [{ userId: "@a:example.org", displayName: "A", capabilities: ["view"] }],
    });
    expect(document.participants().map((p) => p.userId)).toEqual(["@a:example.org"]);
    expect(latest(rosters)).toHaveLength(1);
  });

  it("passes a snapshot request through to the relay's durable answer", async () => {
    // The relay is the only party that can promise storage; the document adds
    // nothing and must invent nothing.
    const { document, socket } = await opened();
    const pending = document.snapshot();
    await settle();
    const take = socket.sent.find((f) => f.type === "snapshot-take") as {
      requestId: string;
    };
    socket.emit({ type: "snapshot-taken", requestId: take.requestId, snapshotId: "snap-9" });
    await expect(pending).resolves.toBe("snap-9");
  });

  it("rejects a snapshot the relay could not persist", async () => {
    // A fabricated id would tell the shell a snapshot exists that nothing
    // stores — the exact failure durable snapshots were built to remove.
    const { document, socket } = await opened();
    const pending = document.snapshot();
    await settle();
    const take = socket.sent.find((f) => f.type === "snapshot-take") as {
      requestId: string;
    };
    socket.emit({ type: "snapshot-error", requestId: take.requestId, reason: "not-persisted" });
    await expect(pending).rejects.toThrow(/could not take/i);
  });

  it("rejects a snapshot pending when the owner closes the session", async () => {
    // The native close event is asynchronous and the handler ignores a socket
    // already nulled, so without an explicit sweep this waiter hangs forever.
    const { document, session } = await opened();
    const pending = document.snapshot();
    await settle();
    session.close();
    await expect(pending).rejects.toThrow(/closed before the snapshot/i);
  });

  it("rejects a snapshot whose connection dropped before the answer", async () => {
    // The relay correlates by request id per connection: a waiter carried across
    // a reconnect waits forever for an answer addressed to a dead socket.
    const { document, socket } = await opened();
    const pending = document.snapshot();
    await settle();
    socket.drop();
    await expect(pending).rejects.toThrow(/closed before the snapshot/i);
  });

  it("closes the session it wraps", async () => {
    const { document, socket } = await opened();
    document.close();
    expect(socket.wasClosed()).toBe(true);
  });
});
