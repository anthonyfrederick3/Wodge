import type { JamElement } from "./document.ts";
import { createJamSession, type JamSession, type SessionSocket } from "./session.ts";

/**
 * Reconnect, against fake sockets at exactly the layer the wire starts.
 *
 * Same conventions as `session.test.ts` — frames pass through real JSON both
 * ways — plus two injections the suite controls: the TIMER, because backoff
 * that really waits would make the suite wait too, and the RANDOM, because
 * jittered delays cannot be asserted unless the jitter is chosen.
 */

const el = (id: string, over: { version?: number; text?: string } = {}): JamElement => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  version: over.version ?? 1,
  versionNonce: 1,
  index: `a${id}`,
  ...(over.text === undefined ? {} : { text: over.text }),
});

interface FakeSocket extends SessionSocket {
  sent: Record<string, unknown>[];
  readonly protocols: readonly string[];
  emit: (frame: Record<string, unknown>) => void;
  /** The SERVER dropping the connection — the close event, not our `close()`. */
  drop: () => void;
  wasClosed: () => boolean;
}

const fakeSocket = (protocols: readonly string[]): FakeSocket => {
  let onMessage: ((data: string) => void) | undefined;
  let onClose: (() => void) | undefined;
  let closed = false;
  const socket: FakeSocket = {
    protocols,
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
    // Through REAL serialisation, like the wire it stands in for.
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

interface ScheduledWait {
  readonly ms: number;
  readonly fire: () => void;
  cancelled: boolean;
}

interface Harness {
  readonly session: JamSession;
  readonly sockets: FakeSocket[];
  readonly minted: string[];
  readonly waits: ScheduledWait[];
  readonly urls: string[];
}

const harness = (
  over: {
    maxAttempts?: number;
    random?: () => number;
    url?: string | (() => Promise<string>);
  } = {},
): Harness => {
  const sockets: FakeSocket[] = [];
  const minted: string[] = [];
  const waits: ScheduledWait[] = [];
  const urls: string[] = [];
  const session = createJamSession({
    url: over.url ?? "ws://relay",
    boardId: "!r:x|b1",
    ticket: () => {
      const ticket = `ticket-${String(minted.length + 1)}`;
      minted.push(ticket);
      return Promise.resolve(ticket);
    },
    connect: (url, protocols) => {
      urls.push(url);
      const socket = fakeSocket(protocols);
      sockets.push(socket);
      return socket;
    },
    reconnect: { baseDelayMs: 1000, maxDelayMs: 8000, maxAttempts: over.maxAttempts ?? 5 },
    wait: (ms, fn) => {
      const scheduled: ScheduledWait = { ms, fire: fn, cancelled: false };
      waits.push(scheduled);
      return () => {
        scheduled.cancelled = true;
      };
    },
    // `1` puts every delay at the top of its jitter band, where the exponential
    // shape is exact and assertable.
    random: over.random ?? (() => 1),
  });
  return { session, sockets, minted, waits, urls };
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
};

const latest = <T>(items: readonly T[]): T => {
  const item = items.at(-1);
  if (item === undefined) throw new Error("Expected at least one item");
  return item;
};

const updates = (socket: FakeSocket): { updateId: string; elements: JamElement[] }[] =>
  socket.sent.filter((f) => f.type === "update") as { updateId: string; elements: JamElement[] }[];

const snapshotFrame = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "snapshot",
  elements: [el("seed")],
  canWrite: true,
  capabilities: ["view", "comment", "edit"],
  ...over,
});

/** Open the first connection and bring it live. */
const live = async (h: Harness, over: Record<string, unknown> = {}): Promise<FakeSocket> => {
  await settle();
  const socket = latest(h.sockets);
  socket.emit(snapshotFrame(over));
  await h.session.ready;
  return socket;
};

/** Fire the pending backoff timer and hand back the socket the attempt opened. */
const attempt = async (h: Harness): Promise<FakeSocket> => {
  latest(h.waits).fire();
  await settle();
  return latest(h.sockets);
};

describe("acknowledgement is the only retirement", () => {
  it("retires an edit only when the relay acknowledges it", async () => {
    const h = harness();
    const socket = await live(h);
    h.session.applyLocal([el("a")]);
    // Broadcasts exclude the sender, so an ack is the ONLY thing that ever tells
    // this client its edit landed. Retiring on send instead would lose every
    // edit that was in flight when the socket dropped.
    expect(h.session.pendingUpdates()).toHaveLength(1);

    socket.emit({ type: "ack", updateId: latest(updates(socket)).updateId });
    expect(h.session.pendingUpdates()).toHaveLength(0);
  });

  it("retires and reports an edit the relay rejected", async () => {
    const h = harness();
    const socket = await live(h);
    const rejections: string[] = [];
    h.session.onReject((rejection) => rejections.push(rejection.reason));
    h.session.applyLocal([el("a")]);
    socket.emit({
      type: "reject",
      updateId: latest(updates(socket)).updateId,
      reason: "no-write-capability",
    });
    // Holding it forever would replay a write the relay has already refused, on
    // every reconnect, indefinitely.
    expect(h.session.pendingUpdates()).toHaveLength(0);
    expect(rejections).toEqual(["no-write-capability"]);
  });

  it("takes a rejected edit off the canvas, not just out of the queue", async () => {
    const h = harness();
    const socket = await live(h, { elements: [el("a", { version: 1 })] });
    const scenes: (readonly JamElement[])[] = [];
    h.session.onRemote((scene) => scenes.push(scene));
    h.session.applyLocal([el("a", { version: 2, text: "refused" })]);
    expect(h.session.scene()[0]).toMatchObject({ version: 2 });

    socket.emit({
      type: "reject",
      updateId: latest(updates(socket)).updateId,
      reason: "no-write-capability",
    });
    // Emptying the queue alone leaves the element in the local document at the
    // HIGHER version, so reconciling the authoritative scene keeps it. The
    // writer goes on seeing refused work and cannot tell it from saved work.
    expect(h.session.scene()[0]).toMatchObject({ version: 1 });
    // And the rollback is ANNOUNCED, so a mounted surface re-renders it away.
    expect(latest(scenes)[0]).toMatchObject({ version: 1 });
  });
});

describe("reconnecting", () => {
  it("mints a fresh ticket for the new socket, never reusing the spent one", async () => {
    const h = harness();
    const socket = await live(h);
    socket.drop();
    const next = await attempt(h);
    // Single-use and short-lived: the first ticket is spent opening socket one,
    // and a session that captured it opens exactly one socket, then cannot
    // recover.
    expect(h.minted).toEqual(["ticket-1", "ticket-2"]);
    expect(next.protocols).toContain("jam.ticket.ticket-2");
    expect(next.protocols).not.toContain("jam.ticket.ticket-1");
  });

  it("resolves a thunked relay url on every attempt, like the ticket", async () => {
    // The thunk form exists for hosts that ask another process where the relay
    // is (the desktop shell's environment, through a command). Resolved per
    // attempt for the same reason the ticket is: a session that captured one
    // answer could never follow a corrected one.
    let asked = 0;
    const h = harness({
      url: () => {
        asked += 1;
        return Promise.resolve(`ws://relay-${String(asked)}`);
      },
    });
    const socket = await live(h);
    socket.drop();
    await attempt(h);
    expect(h.urls.map((url) => url.split("?")[0])).toEqual(["ws://relay-1", "ws://relay-2"]);
  });

  it("replays edits made while disconnected once write is still granted", async () => {
    const h = harness();
    const socket = await live(h);
    socket.drop();
    const updateId = h.session.applyLocal([el("a")]);
    expect(updateId).not.toBeNull();
    const next = await attempt(h);
    next.emit(snapshotFrame({ elements: [] }));
    // Silently dropping them is what the previous plan did. A user who drew
    // during a blip watched their work vanish with nothing said.
    expect(updates(next)).toHaveLength(1);
    expect(latest(updates(next)).updateId).toBe(updateId);
    expect(h.session.scene().map((element) => element.id)).toContain("a");
  });

  it("replays an edit that was in flight when the socket dropped, under its own id", async () => {
    const h = harness();
    const socket = await live(h);
    const updateId = h.session.applyLocal([el("a")]);
    expect(updates(socket)).toHaveLength(1);
    socket.drop();
    const next = await attempt(h);
    next.emit(snapshotFrame({ elements: [] }));
    // The SAME id, not a fresh one: the ack may have been lost after the write
    // landed, and the relay recognising the id is what turns that replay into a
    // no-op instead of a duplicate.
    expect(updates(next).map((u) => u.updateId)).toEqual([updateId]);
  });

  it("discards pending edits and reports it when write was revoked meanwhile", async () => {
    const h = harness();
    const socket = await live(h);
    const rejections: string[] = [];
    h.session.onReject((rejection) => rejections.push(rejection.reason));
    socket.drop();
    h.session.applyLocal([el("a")]);
    const next = await attempt(h);
    next.emit(snapshotFrame({ elements: [], canWrite: false, capabilities: ["view"] }));
    // Replaying them would be a write the server refuses; keeping them silently
    // would leave the canvas showing work no one else can see.
    expect(updates(next)).toHaveLength(0);
    expect(h.session.pendingUpdates()).toHaveLength(0);
    expect(rejections).toEqual(["write-capability-revoked"]);
  });

  it("takes discarded edits off the canvas after a reconnect that revoked write", async () => {
    const h = harness();
    const socket = await live(h, { elements: [el("a", { version: 1 })] });
    socket.drop();
    h.session.applyLocal([el("a", { version: 2, text: "refused" })]);
    expect(h.session.scene()[0]).toMatchObject({ version: 2 });
    const next = await attempt(h);
    next.emit(
      snapshotFrame({
        elements: [el("a", { version: 1 })],
        canWrite: false,
        capabilities: ["view"],
      }),
    );
    // The same rollback as a relay reject, on the other path: pending edits
    // discarded because the grant narrowed must leave the scene too.
    expect(h.session.scene()[0]).toMatchObject({ version: 1 });
  });

  it("replaces the roster on reconnect rather than merging", async () => {
    const h = harness();
    const socket = await live(h);
    socket.emit({
      type: "roster",
      participants: [
        { userId: "@a:example.org", displayName: "A", capabilities: ["view"] },
        { userId: "@b:example.org", displayName: "B", capabilities: ["view"] },
      ],
    });
    expect(h.session.participants()).toHaveLength(2);

    socket.drop();
    const next = await attempt(h);
    next.emit(snapshotFrame({}));
    next.emit({
      type: "roster",
      participants: [{ userId: "@a:example.org", displayName: "A", capabilities: ["view"] }],
    });
    // Merging leaves ghosts of everyone who left during the gap, and presence
    // that says people are watching when they are not is worse than none.
    expect(h.session.participants().map((p) => p.userId)).toEqual(["@a:example.org"]);
  });

  it("reports a capability change that happened during the gap", async () => {
    const h = harness();
    const socket = await live(h);
    const seen: ReadonlySet<string>[] = [];
    h.session.onGrant((capabilities) => seen.push(capabilities));
    socket.drop();
    const next = await attempt(h);
    next.emit(snapshotFrame({ canWrite: false, capabilities: ["view"] }));
    // Same path as any other grant change, so the shell hears about a demotion
    // it slept through.
    expect(latest(seen).has("edit")).toBe(false);
    expect(h.session.canWrite()).toBe(false);
  });

  it("drops cursor sends while disconnected rather than queueing them", async () => {
    const h = harness();
    const socket = await live(h);
    socket.drop();
    h.session.sendCursor(1, 2);
    const next = await attempt(h);
    next.emit(snapshotFrame({}));
    // A cursor is where the pointer IS. Replaying where it was during the gap
    // would show every peer a ghost tour of stale positions.
    expect(next.sent.filter((f) => f.type === "cursor")).toHaveLength(0);
    h.session.sendCursor(3, 4);
    expect(next.sent.filter((f) => f.type === "cursor")).toHaveLength(1);
  });
});

describe("backoff", () => {
  it("does not connect before the backoff timer fires", async () => {
    const h = harness();
    const socket = await live(h);
    socket.drop();
    await settle();
    // The delay is the whole point: a client that reconnects the instant the
    // relay drops it is a retry storm with many friends.
    expect(h.sockets).toHaveLength(1);
    expect(h.minted).toHaveLength(1);
    await attempt(h);
    expect(h.sockets).toHaveLength(2);
  });

  it("doubles the delay per failed attempt, up to the cap", async () => {
    const h = harness();
    const socket = await live(h);
    socket.drop();
    for (let i = 0; i < 4; i += 1) {
      const next = await attempt(h);
      next.drop();
    }
    // base 1000, cap 8000: 1s, 2s, 4s, 8s, 8s — exponential until the cap
    // holds it, so a long outage does not grow an absurd wait.
    expect(h.waits.map((w) => w.ms)).toEqual([1000, 2000, 4000, 8000, 8000]);
  });

  it("jitters the delay by the injected random", async () => {
    const h = harness({ random: () => 0 });
    const socket = await live(h);
    socket.drop();
    // Half the band is the floor: without jitter every client dropped by one
    // relay restart comes back in the same instant, which is the stampede
    // backoff exists to prevent.
    expect(latest(h.waits).ms).toBe(500);
  });

  it("gives up after the bounded attempts and reports closed", async () => {
    const h = harness({ maxAttempts: 2 });
    const socket = await live(h);
    socket.drop();
    (await attempt(h)).drop();
    (await attempt(h)).drop();
    // Bounded: an unreachable relay should not be polled forever by every tab
    // that was ever open on a board.
    expect(h.waits).toHaveLength(2);
    expect(h.session.status()).toBe("closed");
    expect(h.session.applyLocal([el("late")])).toBeNull();
  });

  it("starts the backoff fresh after a successful reconnect", async () => {
    const h = harness();
    const socket = await live(h);
    socket.drop();
    const next = await attempt(h);
    next.emit(snapshotFrame({}));
    next.drop();
    // A NEW outage, not attempt two of the old one: carrying the counter over
    // would make a board give up for good after a handful of separate blips.
    expect(latest(h.waits).ms).toBe(1000);
  });
});

describe("status", () => {
  it("surfaces reconnecting status inside the engine", async () => {
    // A board that has quietly stopped syncing looks identical to one that is
    // working. This is engine-internal: BoardEvent has no connection variant
    // because the port is shared with an engine that has no transport at all.
    const h = harness();
    const statuses: string[] = [];
    h.session.onStatus((status) => statuses.push(status));
    expect(h.session.status()).toBe("connecting");
    const socket = await live(h);
    expect(h.session.status()).toBe("live");
    socket.drop();
    expect(h.session.status()).toBe("reconnecting");
    const next = await attempt(h);
    next.emit(snapshotFrame({}));
    h.session.close();
    expect(statuses).toEqual(["live", "reconnecting", "live", "closed"]);
  });

  it("close during the gap cancels the retry and mints nothing more", async () => {
    const h = harness();
    const socket = await live(h);
    socket.drop();
    h.session.close();
    expect(latest(h.waits).cancelled).toBe(true);
    // Even a timer that fires anyway opens nothing: a socket opened after close
    // is a connection nobody owns, and the relay sees a ghost participant.
    latest(h.waits).fire();
    await settle();
    expect(h.sockets).toHaveLength(1);
    expect(h.minted).toHaveLength(1);
    expect(h.session.status()).toBe("closed");
  });

  it("treats a close before the first snapshot as a mount failure, not a reconnect loop", async () => {
    const h = harness();
    await settle();
    latest(h.sockets).drop();
    // The caller is still awaiting `ready` to mount the board; retrying behind
    // its back would turn a refused connection into a hang with side effects.
    await expect(h.session.ready).rejects.toThrow(/closed before a snapshot/i);
    expect(h.waits).toHaveLength(0);
    expect(h.sockets).toHaveLength(1);
    expect(h.session.status()).toBe("closed");
  });
});
