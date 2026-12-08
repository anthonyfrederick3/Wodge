import { describe, it, expect, vi } from "vitest";
import { EventStatus } from "matrix-js-sdk";
import type { MatrixClient, MatrixEvent } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { WebDataLayer } from "./WebDataLayer";

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function loggedInLayer(client: object) {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = SESSION;
  return layer;
}

function messageEvent(id: string, ts: number): MatrixEvent {
  return {
    getId: () => id,
    getSender: () => "@bob:agency.gov",
    getRoomId: () => "!r:agency.gov",
    getType: () => "m.room.message",
    getTs: () => ts,
    isRedacted: () => false,
    getContent: () => ({ msgtype: "m.text", body: id }),
    getOriginalContent: () => ({ msgtype: "m.text", body: id }),
    getUnsigned: () => ({}),
    getTxnId: () => undefined,
    status: null,
    getServerAggregatedRelation: () => undefined,
    getRelation: () => null,
    replacingEvent: () => null,
    replacingEventDate: () => undefined,
  } as unknown as MatrixEvent;
}

/**
 * Fake whose live timeline starts with the newest `initialLoaded` of `total`
 * events; the rest are "older history on the server". paginateEventTimeline
 * loads an older page (decreasing the loaded-from index), mirroring the SDK.
 */
function timelineFake(total: number, initialLoaded: number) {
  const events = Array.from({ length: total }, (_, i) => messageEvent(`$e${String(i)}`, i));
  let loadedFrom = Math.max(0, total - initialLoaded);
  const timeline = {
    getEvents: () => events.slice(loadedFrom),
    getState: () => ({ getStateEvents: () => null }),
    getPaginationToken: () => (loadedFrom > 0 ? `tok-${String(loadedFrom)}` : null),
  };
  const paginateEventTimeline = vi.fn((_tl: unknown, opts: { limit?: number }) => {
    if (loadedFrom === 0) return Promise.resolve(false);
    loadedFrom = Math.max(0, loadedFrom - (opts.limit ?? 10));
    return Promise.resolve(true);
  });
  const room = {
    roomId: "!r:agency.gov",
    getLiveTimeline: () => timeline,
    getMember: () => null,
  };
  const client = {
    baseUrl: "https://hs.example",
    getUserId: () => SESSION.userId,
    getRoom: (id: string) => (id === room.roomId ? room : null),
    paginateEventTimeline,
    relations: () => Promise.resolve({ events: [], nextBatch: null }),
  };
  return { client, paginateEventTimeline };
}

describe("WebDataLayer.getTimeline pagination", () => {
  it("returns the latest `limit` events from the tip, with prevCursor pointing older", async () => {
    // 100 events all loaded; ask for the latest 10.
    const { client } = timelineFake(100, 100);
    const layer = loggedInLayer(client);
    const page = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(page.events.map((e) => e.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => `$e${String(90 + i)}`),
    );
    expect(page.prevCursor).toBe("$e89");
    expect(page.nextCursor).toBeNull(); // at the tip
  });

  it("backfills older history from the server to fill the window", async () => {
    // Only 5 of 100 loaded initially; asking for 20 must paginate backward.
    const { client, paginateEventTimeline } = timelineFake(100, 5);
    const layer = loggedInLayer(client);
    const page = await layer.getTimeline("!r:agency.gov", null, 20);
    expect(paginateEventTimeline).toHaveBeenCalled();
    expect(page.events).toHaveLength(20);
    expect(page.events.at(-1)?.id).toBe("$e99");
    expect(page.events[0]?.id).toBe("$e80");
    expect(page.prevCursor).toBe("$e79");
  });

  it("pages backward from the oldest displayed event (gap-free)", async () => {
    const { client } = timelineFake(100, 100);
    const layer = loggedInLayer(client);
    const first = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(first.events[0]?.id).toBe("$e90");
    expect(first.prevCursor).toBe("$e89"); // "more older exist" signal
    // Page by passing the oldest displayed event id as `before` (exclusive).
    const oldest = first.events[0]?.id ?? null;
    const older = await layer.getTimeline("!r:agency.gov", oldest, 10);
    expect(older.events.map((e) => e.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => `$e${String(80 + i)}`),
    );
    expect(older.prevCursor).toBe("$e79");
    expect(older.nextCursor).toBe("$e90"); // first event newer than the page
  });

  it("reports prevCursor null once the room start is reached", async () => {
    // 8 events total; ask for 20 — fewer than a page, so we hit the start.
    const { client } = timelineFake(8, 8);
    const layer = loggedInLayer(client);
    const page = await layer.getTimeline("!r:agency.gov", null, 20);
    expect(page.events).toHaveLength(8);
    expect(page.events[0]?.id).toBe("$e0");
    expect(page.prevCursor).toBeNull();
  });

  it("does not paginate when the window is already satisfied", async () => {
    const { client, paginateEventTimeline } = timelineFake(100, 100);
    const layer = loggedInLayer(client);
    await layer.getTimeline("!r:agency.gov", null, 10);
    expect(paginateEventTimeline).not.toHaveBeenCalled();
  });

  it("rejects an unknown room with NotFound", async () => {
    const { client } = timelineFake(10, 10);
    const layer = loggedInLayer(client);
    await expect(layer.getTimeline("!missing:agency.gov", null, 10)).rejects.toMatchObject({
      code: "NotFound",
    });
  });
});

describe("WebDataLayer.getTimeline — reaction hydration vs logout", () => {
  /** An annotated message whose bundled count triggers /relations hydration. */
  function annotatedEvent(id: string, ts: number): MatrixEvent {
    // Object.assign, not spread: the fake is TYPED as the MatrixEvent class,
    // and spreading a class-typed value trips no-misused-spread.
    return Object.assign(messageEvent(id, ts), {
      getServerAggregatedRelation: () => ({
        chunk: [{ type: "m.reaction", key: "👍", count: 1 }],
      }),
    });
  }

  /** A /relations page holding one reaction on `targetId`. */
  function reactionPage(targetId: string) {
    return {
      events: [
        {
          getId: () => "$r1",
          getType: () => "m.reaction",
          getSender: () => "@alice:agency.gov",
          isRedacted: () => false,
          status: null,
          getRelation: () => ({ rel_type: "m.annotation", event_id: targetId, key: "👍" }),
        },
      ],
      nextBatch: null,
    };
  }

  function annotatedTimelineClient(relations: (roomId: string, targetId: string) => unknown) {
    const timeline = {
      getEvents: () => [annotatedEvent("$e1", 1)],
      getState: () => ({ getStateEvents: () => null }),
      getPaginationToken: () => null,
    };
    const room = {
      roomId: "!r:agency.gov",
      getLiveTimeline: () => timeline,
      getMember: () => null,
    };
    return {
      baseUrl: "https://hs.example",
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === room.roomId ? room : null),
      relations,
      stopClient: () => undefined,
      logout: () => Promise.resolve({}),
    };
  }

  it("seeds the reaction cache from /relations (control)", async () => {
    const layer = loggedInLayer(
      annotatedTimelineClient((_roomId, targetId) => Promise.resolve(reactionPage(targetId))),
    );
    await layer.getTimeline("!r:agency.gov", null, 10);
    expect(layer.reactionCache.entry("$e1").reactions).toHaveLength(1);
  });

  it("drops in-flight hydration results after logout (no cache repopulation)", async () => {
    // Logout completes while /relations is outstanding; its response must not
    // seed the cache detachActiveClient just cleared for the next session.
    const layer = loggedInLayer(
      annotatedTimelineClient(async (_roomId, targetId) => {
        await layer.logout();
        return reactionPage(targetId);
      }),
    );
    await layer.getTimeline("!r:agency.gov", null, 10);
    expect(layer.reactionCache.entry("$e1").reactions).toHaveLength(0);
    expect(layer.reactionCache.entry("$e1").complete).toBe(false);
  });
});

describe("WebDataLayer.getTimeline — authenticity shields (E2EE)", () => {
  /** A decrypted message whose wire form was m.room.encrypted. */
  function encryptedMessageEvent(id: string, ts: number): MatrixEvent {
    return Object.assign(messageEvent(id, ts), { isEncrypted: () => true });
  }

  function shieldedTimelineClient(
    events: MatrixEvent[],
    verdicts: Record<string, { shieldColour: number; shieldReason: number | null }>,
    withCrypto = true,
    cryptoApiOverride?: object,
  ) {
    const timeline = {
      getEvents: () => events,
      getState: () => ({ getStateEvents: () => null }),
      getPaginationToken: () => null,
    };
    const room = {
      roomId: "!r:agency.gov",
      getLiveTimeline: () => timeline,
      getMember: () => null,
    };
    const cryptoApi = cryptoApiOverride ?? {
      getEncryptionInfoForEvent: vi.fn((ev: MatrixEvent) =>
        Promise.resolve(verdicts[ev.getId() ?? ""] ?? null),
      ),
    };
    return {
      baseUrl: "https://hs.example",
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === room.roomId ? room : null),
      relations: () => Promise.resolve({ events: [], nextBatch: null }),
      ...(withCrypto ? { getCrypto: () => cryptoApi } : {}),
    };
  }

  it("maps the crypto verdicts onto the page: red, grey, and none", async () => {
    // EventShieldColour: NONE=0, GREY=1, RED=2; EventShieldReason: UNSIGNED_DEVICE=2,
    // AUTHENTICITY_NOT_GUARANTEED=4 (pinned to the SDK enum wire values).
    const layer = loggedInLayer(
      shieldedTimelineClient(
        [
          encryptedMessageEvent("$red", 1),
          encryptedMessageEvent("$grey", 2),
          encryptedMessageEvent("$clean", 3),
          messageEvent("$plain", 4), // unencrypted: never queried
        ],
        {
          $red: { shieldColour: 2, shieldReason: 2 },
          $grey: { shieldColour: 1, shieldReason: 4 },
          $clean: { shieldColour: 0, shieldReason: null },
        },
      ),
    );

    const page = await layer.getTimeline("!r:agency.gov", null, 10);
    const byId = new Map(page.events.map((e) => [e.id, e]));
    expect(byId.get("$red")?.shield).toEqual({ colour: "red", code: "unsigned_device" });
    expect(byId.get("$grey")?.shield).toEqual({
      colour: "grey",
      code: "authenticity_not_guaranteed",
    });
    expect(byId.get("$clean")?.shield).toBeUndefined();
    expect(byId.get("$plain")?.shield).toBeUndefined();
  });

  it("never blocks the page on a shield read failure (that event just goes unshielded)", async () => {
    const layer = loggedInLayer(
      shieldedTimelineClient([encryptedMessageEvent("$e", 1)], {}, true, {
        getEncryptionInfoForEvent: () => Promise.reject(new Error("read boom")),
      }),
    );

    const page = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.shield).toBeUndefined();
  });

  it("stays inert when crypto is unavailable (fakes / crypto-off clients)", async () => {
    const layer = loggedInLayer(
      shieldedTimelineClient(
        [encryptedMessageEvent("$e", 1)],
        { $e: { shieldColour: 2, shieldReason: 2 } },
        false,
      ),
    );
    const page = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(page.events[0]?.shield).toBeUndefined();
  });

  /** An encrypted room whose m.room.encryption enabled at `encTs`. */
  function encryptedRoomClient(events: MatrixEvent[], encTs: number | null) {
    const encEvent = encTs === null ? null : ({ getTs: () => encTs } as unknown as MatrixEvent);
    const timeline = {
      getEvents: () => events,
      getState: () => ({
        getStateEvents: (type: string, key?: string) =>
          type === "m.room.encryption" && key === "" ? encEvent : null,
      }),
      getPaginationToken: () => null,
    };
    const room = {
      roomId: "!r:agency.gov",
      hasEncryptionStateEvent: () => true,
      getLiveTimeline: () => timeline,
      getMember: () => null,
    };
    return {
      baseUrl: "https://hs.example",
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === room.roomId ? room : null),
      relations: () => Promise.resolve({ events: [], nextBatch: null }),
      getCrypto: () => ({ getEncryptionInfoForEvent: () => Promise.resolve(null) }),
    };
  }

  it("flags a CLEARTEXT message sent after encryption was enabled (S1 spoofing gap)", async () => {
    // A homeserver-injected plaintext message in an encrypted room must not
    // render as authentic. Encryption enabled at ts=100.
    const layer = loggedInLayer(
      encryptedRoomClient(
        [
          messageEvent("$historical", 50), // before encryption → legit cleartext
          messageEvent("$injected", 200), // after encryption → suspicious
          encryptedMessageEvent("$normal", 300), // properly encrypted → crypto path (clean)
        ],
        100,
      ),
    );
    const page = await layer.getTimeline("!r:agency.gov", null, 10);
    const byId = new Map(page.events.map((e) => [e.id, e]));
    expect(byId.get("$injected")?.shield).toEqual({ colour: "red", code: "sent_in_clear" });
    expect(byId.get("$historical")?.shield).toBeUndefined();
    expect(byId.get("$normal")?.shield).toBeUndefined();
  });

  it("fails safe: flags cleartext when the encryption-enabled time can't be read", async () => {
    const layer = loggedInLayer(encryptedRoomClient([messageEvent("$c", 200)], null));
    const page = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(page.events[0]?.shield).toEqual({ colour: "red", code: "sent_in_clear" });
  });

  it("does NOT flag the user's own LOCAL ECHO cleartext (status set — genuinely ours)", async () => {
    // Our just-composed message reads as cleartext locally; flagging it would
    // false-positive on every send. A local echo is identified by its non-null
    // status, NOT its sender id.
    const echo = Object.assign(messageEvent("$echo", 200), {
      getSender: () => SESSION.userId,
      status: EventStatus.SENT,
    });
    const layer = loggedInLayer(encryptedRoomClient([echo], 100));
    const page = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(page.events[0]?.shield).toBeUndefined();
  });

  it("does NOT flag the user's own message SYNCED BACK (status null, carries a txnId WE issued)", async () => {
    // matrix-js-sdk keeps the sender's own message as its clear local echo, so
    // `isEncrypted()` is false even in an encrypted room; once it syncs back its status
    // is null. It must NOT be flagged — it's ours, identified by a txnId WE issued (not
    // sender id, and NOT the server's echoed txn_id — see the N2 guard below).
    const own = Object.assign(messageEvent("$own", 200), {
      getSender: () => SESSION.userId,
      status: null,
      getTxnId: () => "m1234567890",
    });
    const layer = loggedInLayer(encryptedRoomClient([own], 100));
    // Record the txn id as one WE issued (as sendMessage does) — the precondition for "ours".
    // The txn set lives on the shield tracker now (A5); record via its public method.
    (
      layer as unknown as { shieldTracker: { recordOwnTxn: (t: string) => void } }
    ).shieldTracker.recordOwnTxn("m1234567890");
    const page = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(page.events[0]?.shield).toBeUndefined();
  });

  it("DOES flag a forged cleartext carrying a server-supplied txnId we never issued (N2/S1)", async () => {
    // The homeserver controls `unsigned.transaction_id`, so it could inject a cleartext
    // "message from yourself" with ANY txn_id to suppress the shield. We trust only txnIds
    // WE generated, so a txnId we never issued must still be shielded.
    const forged = Object.assign(messageEvent("$forged", 200), {
      getSender: () => SESSION.userId,
      status: null,
      getTxnId: () => "server-injected-txn", // NOT in ownTxnIds
    });
    const layer = loggedInLayer(encryptedRoomClient([forged], 100));
    const page = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(page.events[0]?.shield).toEqual({ colour: "red", code: "sent_in_clear" });
  });

  it("DOES flag a forged 'from yourself' cleartext (remote, status null) — server sender isn't trusted (S1)", async () => {
    // A cleartext event's sender is server-set, so a homeserver could inject an
    // unshielded "message from yourself". A remote event (status === null) must be
    // shielded even when it claims our own id — the carve-out is for local echoes
    // only, not sender id.
    const forged = Object.assign(messageEvent("$forged", 200), {
      getSender: () => SESSION.userId, // server claims it's from us
      // status stays null (a synced/remote event, not our local echo)
    });
    const layer = loggedInLayer(encryptedRoomClient([forged], 100));
    const page = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(page.events[0]?.shield).toEqual({ colour: "red", code: "sent_in_clear" });
  });

  it("memoizes shield verdicts across page loads — no re-query per invalidation (P3)", async () => {
    const getEncryptionInfoForEvent = vi.fn((ev: MatrixEvent) =>
      Promise.resolve(ev.getId() === "$e" ? { shieldColour: 2, shieldReason: 2 } : null),
    );
    const layer = loggedInLayer({
      baseUrl: "https://hs.example",
      getUserId: () => SESSION.userId,
      getRoom: (id: string) =>
        id === "!r:agency.gov"
          ? {
              roomId: "!r:agency.gov",
              getLiveTimeline: () => ({
                getEvents: () => [encryptedMessageEvent("$e", 1)],
                getState: () => ({ getStateEvents: () => null }),
                getPaginationToken: () => null,
              }),
              getMember: () => null,
            }
          : null,
      relations: () => Promise.resolve({ events: [], nextBatch: null }),
      getCrypto: () => ({ getEncryptionInfoForEvent }),
    });

    const first = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(first.events[0]?.shield).toEqual({ colour: "red", code: "unsigned_device" });
    // A second load (as a reaction/edit invalidation would trigger) reuses the
    // cached verdict rather than re-querying the crypto stack.
    const second = await layer.getTimeline("!r:agency.gov", null, 10);
    expect(second.events[0]?.shield).toEqual({ colour: "red", code: "unsigned_device" });
    expect(getEncryptionInfoForEvent).toHaveBeenCalledTimes(1);
  });
});
