import { el, fakePool } from "./fake-pool.js";
import {
  createLifecycle,
  type LifecycleAuditEvent,
  type LifecycleClient,
  type ObservedLifecycle,
} from "./lifecycle.js";
import { createStore } from "./store.js";

/**
 * Deletion and retention, against the real store over the shared fake pool and
 * a fake homeserver client.
 *
 * The client fake answers per BOARD, the way the homeserver does: "missing" is a
 * readable room whose board state event is gone, "forbidden" is the service
 * unable to read the room at all — and the whole design turns on those two
 * being different answers.
 */

const ROOM = "!r:example.org";
const BOARD = "!r:example.org|b1";
const DAY = 24 * 60 * 60 * 1000;
const WINDOW = 30 * DAY;

type Answer = ObservedLifecycle | "missing" | "forbidden";

const serviceClientWhere = (
  answers: Record<string, Answer>,
): LifecycleClient & {
  grantAccess: (roomId: string) => void;
  invitePending: (roomId: string) => void;
  asked: string[];
  joins: string[];
} => {
  const granted = new Set<string>();
  const invites = new Set<string>();
  const asked: string[] = [];
  const joins: string[] = [];
  return {
    asked,
    joins,
    grantAccess: (roomId) => {
      granted.add(roomId);
    },
    invitePending: (roomId) => {
      invites.add(roomId);
    },
    boardLifecycle: async (boardId, roomId) => {
      asked.push(boardId);
      await Promise.resolve();
      // A room whose invite has since landed answers like any readable room
      // holding a live board.
      if (granted.has(roomId)) return "active";
      const answer = answers[boardId] ?? "active";
      if (answer === "forbidden") throw new Error(`403 reading ${roomId} as the service`);
      return answer === "missing" ? null : answer;
    },
    // Synapse's rule: a join succeeds exactly when an invite is pending, and
    // membership makes the room readable from then on.
    joinRoom: async (roomId) => {
      joins.push(roomId);
      await Promise.resolve();
      if (!invites.has(roomId)) return false;
      invites.delete(roomId);
      granted.add(roomId);
      return true;
    },
  };
};

const setup = () => {
  let t = 1_000_000;
  const now = (): number => t;
  const advance = (ms: number): void => {
    t += ms;
  };
  const pool = fakePool({ now });
  const store = createStore(pool);
  const events: LifecycleAuditEvent[] = [];
  const lifecycleWith = (answers: Record<string, Answer>) => {
    const homeserver = serviceClientWhere(answers);
    const lifecycle = createLifecycle({
      store,
      homeserver,
      retentionMs: WINDOW,
      now,
      audit: (event) => {
        events.push(event);
      },
    });
    return { homeserver, lifecycle };
  };
  return { pool, store, now, advance, events, lifecycleWith };
};

describe("the lifecycle sweep", () => {
  it("stamps deleted_at when the service sees the board is gone", async () => {
    const { store, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "missing" });
    await lifecycle.sweepLifecycle();

    // The SERVICE asked, from a room it can read — the only answer that
    // distinguishes "gone" from "not yours".
    expect(await store.deletedAt(BOARD)).not.toBeNull();
  });

  it("stamps deleted_at for a board whose lifecycle says deleted", async () => {
    const { store, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "deleted" });
    await lifecycle.sweepLifecycle();
    expect(await store.deletedAt(BOARD)).not.toBeNull();
  });

  it("draws NO conclusion when the service cannot read the room", async () => {
    const { store, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "forbidden" });
    const health = await lifecycle.sweepLifecycle();

    // The service being removed from a room must not delete every board in it.
    // A refusal says nothing about whether the board exists — that is the same
    // 403/404 indistinguishability the user-scoped path is barred for, and a
    // service token does not escape it by being a service token.
    expect(await store.deletedAt(BOARD)).toBeNull();
    expect(health.inconclusive).toBe(1);
  });

  it("draws no conclusion when the homeserver is unreachable", async () => {
    // Same rule, and the more common case: an outage must not read as a mass
    // deletion of everything the service was holding.
    const { store, now } = setup();
    await store.saveScene(BOARD, [el("a")]);
    await store.saveScene("!other:example.org|b2", [el("b")]);
    const unreachable: LifecycleClient = {
      boardLifecycle: async () => {
        await Promise.resolve();
        throw new Error("fetch failed: ECONNREFUSED");
      },
      joinRoom: () => Promise.resolve(false),
    };
    const lifecycle = createLifecycle({ store, homeserver: unreachable, now });

    const health = await lifecycle.sweepLifecycle();
    expect(await store.deletedAt(BOARD)).toBeNull();
    expect(await store.deletedAt("!other:example.org|b2")).toBeNull();
    expect(health.inconclusive).toBe(2);
    expect([...health.inaccessibleRooms].sort()).toEqual(["!other:example.org", ROOM]);
  });

  it("retries a room that was inaccessible last time", async () => {
    const { store, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { homeserver, lifecycle } = lifecycleWith({ [BOARD]: "forbidden" });
    await lifecycle.sweepLifecycle();

    // The invite that failed at enable time has since landed — which is the
    // whole recovery path for a best-effort invite. A sweep that gave up on a
    // room permanently would make that failure permanent too.
    homeserver.grantAccess(ROOM);
    const health = await lifecycle.sweepLifecycle();
    expect(health.inconclusive).toBe(0);
    expect(health.inaccessibleRooms).toEqual([]);
  });

  it("accepts a pending invite and concludes in the same sweep", async () => {
    // A board enabled but never opened: the invite sat pending because nothing
    // runs a /sync loop to notice it. The sweep discovering it cannot read the
    // room IS the notice — it accepts the invite and looks again, so the board
    // does not stay invisible to retention until someone opens it.
    const { store, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { homeserver, lifecycle } = lifecycleWith({ [BOARD]: "forbidden" });
    homeserver.invitePending(ROOM);

    const health = await lifecycle.sweepLifecycle();

    expect(homeserver.joins).toEqual([ROOM]);
    expect(health.inconclusive).toBe(0);
    expect(health.inaccessibleRooms).toEqual([]);
  });

  it("attempts the join once per room per sweep, not once per board", async () => {
    // Boards share rooms; a room that refused the join refuses it for every
    // board behind it, and asking again within the sweep only hammers a
    // homeserver that just said no.
    const { store, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    await store.saveScene("!r:example.org|b2", [el("b")]);
    const { homeserver, lifecycle } = lifecycleWith({
      [BOARD]: "forbidden",
      "!r:example.org|b2": "forbidden",
    });

    const health = await lifecycle.sweepLifecycle();

    expect(homeserver.joins).toEqual([ROOM]);
    expect(health.inconclusive).toBe(2);
    expect(health.inaccessibleRooms).toEqual([ROOM]);
  });

  it("stays inconclusive when the room is unreadable even after joining", async () => {
    // Join succeeded, read still refused — federation lag, a permissions
    // quirk. One retry, then the same no-conclusion rule as any unreadable
    // room: nothing is stamped, the room is named, next sweep tries again.
    const { store, now } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const stillUnreadable: LifecycleClient = {
      boardLifecycle: async () => {
        await Promise.resolve();
        throw new Error(`403 reading ${ROOM} as the service`);
      },
      joinRoom: () => Promise.resolve(true),
    };
    const lifecycle = createLifecycle({ store, homeserver: stillUnreadable, now });

    const health = await lifecycle.sweepLifecycle();

    expect(await store.deletedAt(BOARD)).toBeNull();
    expect(health.inconclusive).toBe(1);
    expect(health.inaccessibleRooms).toEqual([ROOM]);
  });

  it("reports which rooms it cannot read", async () => {
    const { store, lifecycleWith } = setup();
    // Two boards in the unreadable room, one in a readable one: rooms are
    // named once each, and a readable room never appears.
    await store.saveScene(BOARD, [el("a")]);
    await store.saveScene("!r:example.org|b2", [el("b")]);
    await store.saveScene("!other:example.org|b3", [el("c")]);
    const { lifecycle } = lifecycleWith({
      [BOARD]: "forbidden",
      "!r:example.org|b2": "forbidden",
      "!other:example.org|b3": "active",
    });
    const health = await lifecycle.sweepLifecycle();

    // Named, not counted. An operator re-invites a room; a number tells them
    // something is wrong and nothing about where.
    expect(health.inaccessibleRooms).toEqual([ROOM]);
  });

  it("leaves an archived board alone", async () => {
    // Archive is reversible. Purging it would make the one lifecycle transition
    // users are told is safe the one that destroys their work.
    const { store, advance, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "archived" });
    await lifecycle.sweepLifecycle();
    expect(await store.deletedAt(BOARD)).toBeNull();

    advance(WINDOW * 2);
    await lifecycle.sweepRetention();
    expect(await store.loadScene(BOARD)).not.toEqual([]);
  });

  it("clears deleted_at when a stamped board reappears within the window", async () => {
    // Deletion in Matrix is one state event, and so is putting it back. A stamp
    // that survived the un-deletion would purge a board everyone can see again.
    const { store, advance, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const answers: Record<string, Answer> = { [BOARD]: "missing" };
    const { lifecycle } = lifecycleWith(answers);
    await lifecycle.sweepLifecycle();
    expect(await store.deletedAt(BOARD)).not.toBeNull();

    advance(DAY);
    answers[BOARD] = "active";
    await lifecycle.sweepLifecycle();
    expect(await store.deletedAt(BOARD)).toBeNull();

    // And the retention sweep now has nothing to purge, however old the row.
    advance(WINDOW * 2);
    await lifecycle.sweepRetention();
    expect(await store.loadScene(BOARD)).not.toEqual([]);
  });

  it("does not slide the window by re-stamping a board it already marked", async () => {
    // Every sweep re-observes the gone board. If each observation re-stamped,
    // deleted_at would track the sweep cadence and never grow older than the
    // window — a deletion that never completes.
    const { store, advance, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "missing" });
    await lifecycle.sweepLifecycle();
    const first = await store.deletedAt(BOARD);

    advance(DAY);
    await lifecycle.sweepLifecycle();
    expect(await store.deletedAt(BOARD)).toEqual(first);
  });

  it("asks nothing about a board it has already purged", async () => {
    // There is nothing left to decide: the content is gone and only the
    // tombstone clock matters. Asking would also re-name the room as
    // inaccessible forever if the service lost it AFTER the purge.
    const { store, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    await store.purgeBoard(BOARD);
    const { homeserver, lifecycle } = lifecycleWith({ [BOARD]: "forbidden" });
    const health = await lifecycle.sweepLifecycle();
    expect(homeserver.asked).toEqual([]);
    expect(health.inconclusive).toBe(0);
  });

  it("does NOT purge on an authorisation denial", async () => {
    // The bridge makes 403 and 404 indistinguishable BY DESIGN — probing which
    // one applies would reveal which rooms exist to anyone holding a string. So
    // a removed user's denial says nothing about whether the board exists, and
    // treating it as deletion would destroy a board that is live for everyone
    // else, triggered by the one person who just lost access to it.
    const { store, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "active" });
    await lifecycle.onDenied(BOARD);
    expect(await store.loadScene(BOARD)).not.toEqual([]);
    expect(await store.deletedAt(BOARD)).toBeNull();
  });
});

describe("the retention sweep", () => {
  it("retains deleted data for the configured window, then sweeps it", async () => {
    // Deletion is not always intended, and a retention window is the only thing
    // standing between a misclick and unrecoverable loss.
    const { store, advance, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    await store.saveScene("!r:example.org|live", [el("b")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "missing", "!r:example.org|live": "active" });
    await lifecycle.sweepLifecycle();

    advance(WINDOW - 1);
    await lifecycle.sweepRetention();
    expect(await store.loadScene(BOARD)).not.toEqual([]);

    advance(2);
    await lifecycle.sweepRetention();
    expect(await store.loadScene(BOARD)).toEqual([]);
    // The unstamped board survives every sweep: retention purges what the
    // lifecycle sweep concluded is deleted, never what merely exists.
    expect(await store.loadScene("!r:example.org|live")).not.toEqual([]);
  });

  it("purges a deleted board's scene and rows", async () => {
    const { pool, store, advance, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a"), el("b")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "deleted" });
    await lifecycle.sweepLifecycle();
    advance(WINDOW + 1);
    const swept = await lifecycle.sweepRetention();

    expect(swept.purged).toEqual([BOARD]);
    // A tombstone, not a deleted row: racing writes must still lose (Task 7's
    // guarantee, which this sweep triggers but must not weaken).
    const row = pool.rows.get(BOARD);
    expect(row?.elements).toBe("[]");
    expect(row?.purged_at).not.toBeNull();
  });

  it("stamps a board on the explicit service-level signal", async () => {
    // markDeleted is the one push path, and it is SERVICE-level: an operator or
    // a trusted job, never a user-scoped request.
    const { store, advance, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "active" });
    await lifecycle.markDeleted(BOARD);
    expect(await store.deletedAt(BOARD)).not.toBeNull();

    advance(WINDOW + 1);
    await lifecycle.sweepRetention();
    expect(await store.loadScene(BOARD)).toEqual([]);
  });

  it("clears a tombstone only after a full window has passed since the purge", async () => {
    // The tombstone is what an in-flight write loses to, so it outlives the
    // purge by a whole further window — by which time no write from before the
    // purge can still be in flight. Only then is the row itself removable.
    const { pool, store, advance, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "missing" });
    await lifecycle.sweepLifecycle();
    advance(WINDOW + 1);
    await lifecycle.sweepRetention();
    expect(pool.rows.has(BOARD)).toBe(true);

    advance(WINDOW - 1);
    await lifecycle.sweepRetention();
    expect(pool.rows.has(BOARD)).toBe(true);

    advance(2);
    const swept = await lifecycle.sweepRetention();
    expect(swept.droppedTombstones).toEqual([BOARD]);
    expect(pool.rows.has(BOARD)).toBe(false);
  });

  it("records a purge in the audit log", async () => {
    const { store, advance, events, lifecycleWith } = setup();
    await store.saveScene(BOARD, [el("a")]);
    const { lifecycle } = lifecycleWith({ [BOARD]: "missing" });
    await lifecycle.sweepLifecycle();
    const stamped = await store.deletedAt(BOARD);
    advance(WINDOW + 1);
    await lifecycle.sweepRetention();

    expect(events).toEqual([
      {
        action: "purge",
        boardId: BOARD,
        roomId: ROOM,
        deletedAt: stamped?.toISOString(),
        at: new Date(1_000_000 + WINDOW + 1).toISOString(),
      },
    ]);
  });
});

describe("the audit sink and the destruction it records", () => {
  it("does not destroy what it could not audit", async () => {
    // The sink is the deployment's log path, and destruction that outruns its
    // own record is the one order of failure an audit trail cannot recover
    // from. A refused audit stops the purge; the next sweep retries both.
    const pool = fakePool();
    const store = createStore(pool);
    await store.saveScene(BOARD, [el("a")]);
    await store.markDeleted(BOARD, new Date(0));
    const lifecycle = createLifecycle({
      store,
      homeserver: {
        boardLifecycle: () => Promise.resolve(null),
        joinRoom: () => Promise.resolve(false),
      },
      now: () => 40 * 24 * 60 * 60 * 1000,
      audit: () => {
        throw new Error("the log pipeline is down");
      },
    });
    await expect(lifecycle.sweepRetention()).rejects.toThrow(/log pipeline/);
    // The scene SURVIVES: unaudited destruction never happened.
    const row = pool.rows.get(BOARD);
    expect(row?.purged_at ?? null).toBeNull();
    expect(JSON.parse(row?.elements ?? "[]")).toHaveLength(1);
  });
});

describe("the crash window between tombstone and snapshot sweep", () => {
  it("removes snapshots a crashed purge left behind", async () => {
    // The purge is two statements: tombstone, then snapshot delete. A crash
    // between them leaves a board marked purged whose snapshots still hold the
    // deleted content — and nothing else would retry, because the sweep's purge
    // branch skips rows already stamped. The retention pass re-sweeps snapshots
    // for every tombstoned row instead.
    const pool = fakePool();
    const store = createStore(pool);
    await store.saveScene(BOARD, [el("a")]);
    await store.saveSnapshot(BOARD, [el("a")]);
    // The crash, simulated at the seam: tombstone landed, sweep did not.
    const snapshot = new Map(pool.snapshots);
    await store.purgeBoard(BOARD);
    for (const [id, row] of snapshot) pool.snapshots.set(id, row);
    expect(pool.snapshots.size).toBe(1);

    const lifecycle = createLifecycle({
      store,
      homeserver: {
        boardLifecycle: () => Promise.resolve(null),
        joinRoom: () => Promise.resolve(false),
      },
      now: () => 1000,
    });
    await lifecycle.sweepRetention();
    expect(pool.snapshots.size).toBe(0);
  });
});
