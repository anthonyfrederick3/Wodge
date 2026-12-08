import { describe, it, expect } from "vitest";
import type { MatrixClient, MatrixEvent, Room } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { WebDataLayer } from "./WebDataLayer";
import { at } from "../../test-utils/at";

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

function messageEvent(id: string, sender: string, body: string, ts: number): MatrixEvent {
  return {
    getType: () => "m.room.message",
    isRedacted: () => false,
    getContent: () => ({ msgtype: "m.text", body }),
    getSender: () => sender,
    getTs: () => ts,
    getId: () => id,
  } as unknown as MatrixEvent;
}

function roomWith(events: MatrixEvent[]): Room {
  return {
    roomId: "!r:agency.gov",
    name: "general",
    getMember: () => null,
    getLiveTimeline: () => ({ getEvents: () => events }),
  } as unknown as Room;
}

/**
 * A joined non-space room with an explicit id/name, a canonical-alias getter
 * (for `in:` resolution), and a live timeline whose state reports no create
 * event (so `isSpace` is false). Used by the in:/in-space search tests.
 */
function roomWithId(roomId: string, name: string, events: MatrixEvent[] = []): Room {
  return {
    roomId,
    name,
    getCanonicalAlias: () => null,
    getMember: () => null,
    getAvatarUrl: () => null,
    getLiveTimeline: () => ({
      getEvents: () => events,
      getState: () => ({ getStateEvents: () => null }),
    }),
  } as unknown as Room;
}

/**
 * A joined Space stub: `isSpaceRoom`/a create event make `isSpace` true, and the
 * live state serves the given `m.space.child` ids so `spaceChildRefs` resolves
 * its direct children. Children not in `getRoom` classify as rooms.
 */
function spaceRoomStub(spaceId: string, name: string, childIds: string[]): Room {
  return {
    roomId: spaceId,
    name,
    getCanonicalAlias: () => null,
    isSpaceRoom: () => true,
    getMember: () => null,
    getLiveTimeline: () => ({
      getEvents: () => [],
      getState: () => ({
        getStateEvents: (type: string, key?: string) => {
          if (type === "m.space.child")
            return childIds.map((cid) => ({
              getStateKey: () => cid,
              getContent: () => ({ via: ["agency.gov"] }),
            }));
          if (type === "m.room.create") return key === undefined ? [{}] : {};
          return key === undefined ? [] : null;
        },
      }),
    }),
  } as unknown as Room;
}

const ROOM_SCOPE = { kind: "room", id: "!r:agency.gov" } as const;
const GLOBAL_SCOPE = { kind: "global" } as const;

/** A client.search stub for a homeserver that doesn't support /search. */
function unsupportedSearch() {
  return vi.fn().mockRejectedValue(
    Object.assign(new Error("[404] M_UNRECOGNIZED"), {
      httpStatus: 404,
      errcode: "M_UNRECOGNIZED",
    }),
  );
}

interface ResultOpts {
  id: string;
  roomId: string;
  sender: string;
  body?: string;
  ts: number;
  displayname?: string;
  type?: string;
}

/** Build one homeserver /search result row. */
function searchResult(opts: ResultOpts) {
  const content = opts.body === undefined ? {} : { msgtype: "m.text", body: opts.body };
  return {
    rank: 1,
    result: {
      event_id: opts.id,
      room_id: opts.roomId,
      sender: opts.sender,
      type: opts.type ?? "m.room.message",
      origin_server_ts: opts.ts,
      content,
    },
    context: {
      events_before: [],
      events_after: [],
      profile_info:
        opts.displayname !== undefined ? { [opts.sender]: { displayname: opts.displayname } } : {},
    },
  };
}

/** The room_events block of the body passed to the first client.search call. */
function firstSearchBody(search: { mock: { calls: unknown[][] } }) {
  const arg = search.mock.calls[0]?.[0] as {
    body: {
      search_categories: {
        room_events: {
          search_term: string;
          keys: string[];
          filter?: {
            limit?: number;
            rooms?: string[];
            senders?: string[];
            contains_url?: boolean;
          };
        };
      };
    };
  };
  return arg.body.search_categories.room_events;
}

/** Wrap result rows in a /search response, with an optional next_batch token. */
function searchResponse(results: ReturnType<typeof searchResult>[], nextBatch?: string) {
  return {
    search_categories: {
      room_events: {
        count: results.length,
        results,
        ...(nextBatch !== undefined ? { next_batch: nextBatch } : {}),
      },
    },
  };
}

describe("WebDataLayer.search (server-side /search)", () => {
  it("maps homeserver results and returns an s:-namespaced next cursor", async () => {
    const search = vi.fn().mockResolvedValue(
      searchResponse(
        [
          searchResult({
            id: "$3",
            roomId: "!a:agency.gov",
            sender: "@carol:agency.gov",
            body: "revised BUDGET attached",
            ts: 300,
            displayname: "Carol",
          }),
          searchResult({
            id: "$1",
            roomId: "!a:agency.gov",
            sender: "@bob:agency.gov",
            body: "the budget is set",
            ts: 100,
          }),
        ],
        "TOKEN2",
      ),
    );
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null, search });

    const page = await layer.search(
      { raw: "budget", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );

    expect(page.items.map((h) => h.eventId)).toEqual(["$3", "$1"]);
    expect(page.items[0]).toMatchObject({
      roomId: "!a:agency.gov",
      senderDisplayName: "Carol", // from context.profile_info
      snippet: "revised BUDGET attached",
    });
    expect(at(page.items, 1).senderDisplayName).toBe("bob"); // no profile → localpart
    expect(page.nextCursor).toBe("s:TOKEN2");
  });

  it("asks the server for content.body and filters by room for room scope", async () => {
    const search = vi.fn().mockResolvedValue(searchResponse([]));
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null, search });

    await layer.search({ raw: "x", scope: ROOM_SCOPE, sort: "recent" }, null, 50);

    const roomEvents = firstSearchBody(search);
    expect(roomEvents.search_term).toBe("x");
    expect(roomEvents.keys).toEqual(["content.body"]);
    expect(roomEvents.filter?.rooms).toEqual(["!r:agency.gov"]);
    expect(roomEvents.filter?.limit).toBe(50); // honours the page-size argument
  });

  it("sets the limit but no room filter for global scope", async () => {
    const search = vi.fn().mockResolvedValue(searchResponse([]));
    // getRooms backs the (empty-result → fuzzy) fallback scan; no loaded rooms.
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => null,
      getRooms: () => [],
      search,
    });

    await layer.search({ raw: "x", scope: GLOBAL_SCOPE, sort: "recent" }, null, 25);

    const filter = firstSearchBody(search).filter;
    expect(filter?.limit).toBe(25);
    expect(filter?.rooms).toBeUndefined();
  });

  it("passes an s: cursor back to the server as next_batch", async () => {
    const search = vi.fn().mockResolvedValue(searchResponse([]));
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null, search });

    await layer.search({ raw: "x", scope: GLOBAL_SCOPE, sort: "recent" }, "s:TOK", 50);

    expect(search).toHaveBeenCalledWith(expect.objectContaining({ next_batch: "TOK" }));
  });

  it("flags an encrypted result with no readable body as encryptedNoKeys", async () => {
    const search = vi.fn().mockResolvedValue(
      searchResponse([
        searchResult({
          id: "$e",
          roomId: "!a:agency.gov",
          sender: "@s:agency.gov",
          ts: 1,
          type: "m.room.encrypted",
        }),
      ]),
    );
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null, search });

    const page = await layer.search({ raw: "x", scope: GLOBAL_SCOPE, sort: "recent" }, null, 50);
    expect(page.items[0]).toMatchObject({ encryptedNoKeys: true, snippet: "" });
  });

  it("falls back to the loaded-timeline scan when the server doesn't support /search", async () => {
    const room = roomWith([messageEvent("$1", "@bob:agency.gov", "the budget is set", 100)]);
    const search = vi.fn().mockRejectedValue(
      Object.assign(new Error("[404] M_UNRECOGNIZED"), {
        httpStatus: 404,
        errcode: "M_UNRECOGNIZED",
      }),
    );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      getRooms: () => [room],
      search,
    });

    const page = await layer.search({ raw: "budget", scope: ROOM_SCOPE, sort: "recent" }, null, 50);
    expect(page.items.map((h) => h.eventId)).toEqual(["$1"]);
  });

  it("does not fall back on a 404 carrying a specific errcode (real failure)", async () => {
    const room = roomWith([messageEvent("$1", "@bob:agency.gov", "the budget is set", 100)]);
    const search = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("[404] M_NOT_FOUND"), { httpStatus: 404, errcode: "M_NOT_FOUND" }),
      );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      getRooms: () => [room],
      search,
    });

    await expect(
      layer.search({ raw: "budget", scope: ROOM_SCOPE, sort: "recent" }, null, 50),
    ).rejects.toBeDefined();
  });

  it("sends only the free text as search_term and a qualified from: as native senders", async () => {
    const search = vi.fn().mockResolvedValue(searchResponse([]));
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => null,
      getRooms: () => [],
      search,
    });

    await layer.search(
      { raw: "from:@alice:agency.gov budget plan", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );

    const roomEvents = firstSearchBody(search);
    expect(roomEvents.search_term).toBe("budget plan"); // operators stripped
    expect(roomEvents.filter?.senders).toEqual(["@alice:agency.gov"]);
  });

  it("does NOT send has:link as contains_url; applies it as a body-URL post-filter", async () => {
    // contains_url means content.url (media), not a URL in the body — so has:link
    // must be post-filtered, never pushed to the server (which would drop the
    // plain-text link message below).
    const search = vi.fn().mockResolvedValue(
      searchResponse([
        searchResult({
          id: "$link",
          roomId: "!a:agency.gov",
          sender: "@s:agency.gov",
          body: "report https://x.io/a",
          ts: 2,
        }),
        searchResult({
          id: "$plain",
          roomId: "!a:agency.gov",
          sender: "@s:agency.gov",
          body: "report only",
          ts: 1,
        }),
      ]),
    );
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null, search });

    const page = await layer.search(
      { raw: "report has:link", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );

    const roomEvents = firstSearchBody(search);
    expect(roomEvents.search_term).toBe("report");
    expect(roomEvents.filter?.contains_url).toBeUndefined();
    expect(page.items.map((h) => h.eventId)).toEqual(["$link"]);
  });

  it("serves a filter-only query from the local scan (no empty-term server call)", async () => {
    const room = roomWith([
      messageEvent("$alice", "@alice:agency.gov", "anything", 100),
      messageEvent("$bob", "@bob:agency.gov", "other", 200),
    ]);
    const search = vi.fn(); // /search must NOT be called with an empty search_term
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      getRooms: () => [room],
      search,
    });

    const page = await layer.search(
      { raw: "from:@alice:agency.gov", scope: ROOM_SCOPE, sort: "recent" },
      null,
      50,
    );

    expect(search).not.toHaveBeenCalled();
    expect(page.items.map((h) => h.eventId)).toEqual(["$alice"]);
  });

  it("serves an after:-only query from the local scan", async () => {
    const room = roomWith([
      messageEvent("$old", "@s:agency.gov", "x", Date.parse("2026-05-01T00:00:00Z")),
      messageEvent("$new", "@s:agency.gov", "y", Date.parse("2026-06-10T00:00:00Z")),
    ]);
    const search = vi.fn();
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      getRooms: () => [room],
      search,
    });

    const page = await layer.search(
      { raw: "after:2026-06-01", scope: ROOM_SCOPE, sort: "recent" },
      null,
      50,
    );

    expect(search).not.toHaveBeenCalled();
    expect(page.items.map((h) => h.eventId)).toEqual(["$new"]);
  });

  it("post-filters server results by a bare from: localpart (not sent natively)", async () => {
    const search = vi.fn().mockResolvedValue(
      searchResponse([
        searchResult({
          id: "$bob",
          roomId: "!a:agency.gov",
          sender: "@bob:agency.gov",
          body: "budget",
          ts: 2,
        }),
        searchResult({
          id: "$amy",
          roomId: "!a:agency.gov",
          sender: "@amy:agency.gov",
          body: "budget",
          ts: 1,
        }),
      ]),
    );
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null, search });

    const page = await layer.search(
      { raw: "from:bob budget", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$bob"]);
    // A bare localpart isn't a valid `senders` entry, so it's left to the post-filter.
    expect(firstSearchBody(search).filter?.senders).toBeUndefined();
  });

  it("post-filters server results by an after: date", async () => {
    const search = vi.fn().mockResolvedValue(
      searchResponse([
        searchResult({
          id: "$new",
          roomId: "!a:agency.gov",
          sender: "@s:agency.gov",
          body: "budget",
          ts: Date.parse("2026-06-10T00:00:00Z"),
        }),
        searchResult({
          id: "$old",
          roomId: "!a:agency.gov",
          sender: "@s:agency.gov",
          body: "budget",
          ts: Date.parse("2026-05-01T00:00:00Z"),
        }),
      ]),
    );
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null, search });

    const page = await layer.search(
      { raw: "budget after:2026-06-01", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$new"]);
  });

  it("resolves in: to a room and scopes the server search to it", async () => {
    const general = roomWithId("!gen:agency.gov", "general");
    const random = roomWithId("!rnd:agency.gov", "random");
    const search = vi.fn().mockResolvedValue(
      searchResponse([
        searchResult({
          id: "$1",
          roomId: "!gen:agency.gov",
          sender: "@bob:agency.gov",
          body: "budget",
          ts: 1,
        }),
      ]),
    );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRooms: () => [general, random],
      getRoom: (id: string) =>
        id === "!gen:agency.gov" ? general : id === "!rnd:agency.gov" ? random : null,
      search,
    });

    const page = await layer.search(
      { raw: "budget in:general", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );

    expect(firstSearchBody(search).filter?.rooms).toEqual(["!gen:agency.gov"]);
    expect(page.items.map((h) => h.eventId)).toEqual(["$1"]);
  });

  it("resolves in-space: to the space's child rooms and scopes the server search", async () => {
    const space = spaceRoomStub("!eng:agency.gov", "Engineering", ["!backend:agency.gov"]);
    const search = vi.fn().mockResolvedValue(
      searchResponse([
        searchResult({
          id: "$b",
          roomId: "!backend:agency.gov",
          sender: "@bob:agency.gov",
          body: "budget",
          ts: 1,
        }),
      ]),
    );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRooms: () => [space],
      // The child room isn't locally known → classified as a room (not a space).
      getRoom: (id: string) => (id === "!eng:agency.gov" ? space : null),
      search,
    });

    const page = await layer.search(
      { raw: "budget in-space:Engineering", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );

    expect(firstSearchBody(search).filter?.rooms).toEqual(["!backend:agency.gov"]);
    expect(page.items.map((h) => h.eventId)).toEqual(["$b"]);
  });

  it("ANDs in: and in-space: — a room must satisfy both operators", async () => {
    const space = spaceRoomStub("!eng:agency.gov", "Engineering", [
      "!backend:agency.gov",
      "!frontend:agency.gov",
    ]);
    const backend = roomWithId("!backend:agency.gov", "backend");
    const search = vi.fn().mockResolvedValue(searchResponse([]));
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRooms: () => [space, backend],
      getRoom: (id: string) =>
        id === "!eng:agency.gov" ? space : id === "!backend:agency.gov" ? backend : null,
      search,
    });

    await layer.search(
      { raw: "budget in:backend in-space:Engineering", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );

    // {backend,frontend} ∩ {backend} → only backend.
    expect(firstSearchBody(search).filter?.rooms).toEqual(["!backend:agency.gov"]);
  });

  it("returns no results without hitting the server when in: names nothing known", async () => {
    const search = vi.fn();
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRooms: () => [],
      getRoom: () => null,
      search,
    });

    await expect(
      layer.search({ raw: "budget in:ghost", scope: GLOBAL_SCOPE, sort: "recent" }, null, 50),
    ).resolves.toEqual({ items: [] });
    expect(search).not.toHaveBeenCalled();
  });

  it("falls back to fuzzy matches over loaded messages when the server finds no exact hits", async () => {
    const room = roomWithId("!r:agency.gov", "general", [
      messageEvent("$1", "@bob:agency.gov", "the budget is set", 100),
    ]);
    const search = vi.fn().mockResolvedValue(searchResponse([])); // exact: nothing
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      getRooms: () => [room],
      search,
    });

    const page = await layer.search(
      { raw: "buget", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );

    expect(search).toHaveBeenCalled(); // exact server search is attempted first
    expect(page.items.map((h) => h.eventId)).toEqual(["$1"]);
    expect(page.items[0]?.fuzzy).toBe(true);
  });

  it("does not fuzzy-fall-back when the server returns exact hits", async () => {
    const search = vi.fn().mockResolvedValue(
      searchResponse([
        searchResult({
          id: "$1",
          roomId: "!a:agency.gov",
          sender: "@bob:agency.gov",
          body: "budget",
          ts: 1,
        }),
      ]),
    );
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null, search });

    const page = await layer.search(
      { raw: "budget", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$1"]);
    expect(page.items[0]?.fuzzy).toBeUndefined();
  });

  it("surfaces a real server failure instead of masking it as no results", async () => {
    const search = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("[500] boom"), { httpStatus: 500 }));
    // A loaded room is available, but a 5xx must NOT silently fall back to it.
    const room = roomWith([messageEvent("$1", "@bob:agency.gov", "the budget is set", 100)]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      getRooms: () => [room],
      search,
    });

    await expect(
      layer.search({ raw: "budget", scope: ROOM_SCOPE, sort: "recent" }, null, 50),
    ).rejects.toBeDefined();
  });
});

describe("WebDataLayer.search (loaded-timeline fallback)", () => {
  it("returns case-insensitive matches in a room, most recent first", async () => {
    const room = roomWith([
      messageEvent("$1", "@bob:agency.gov", "the budget is set", 100),
      messageEvent("$2", "@alice:agency.gov", "lunch?", 200),
      messageEvent("$3", "@carol:agency.gov", "revised BUDGET attached", 300),
    ]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      search: unsupportedSearch(),
    });

    const page = await layer.search({ raw: "budget", scope: ROOM_SCOPE, sort: "recent" }, null, 50);

    expect(page.items.map((h) => h.eventId)).toEqual(["$3", "$1"]);
    expect(page.items[0]).toMatchObject({
      roomId: "!r:agency.gov",
      roomName: "general",
      senderDisplayName: "carol", // no member → localpart fallback
      snippet: "revised BUDGET attached",
    });
  });

  it("flags an attachment hit from the loaded scan (RD5 — matches index/server paths)", async () => {
    const imageEvent = {
      getType: () => "m.room.message",
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.image", body: "budget chart.png" }),
      getSender: () => "@bob:agency.gov",
      getTs: () => 100,
      getId: () => "$img",
    } as unknown as MatrixEvent;
    const room = roomWith([imageEvent]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      search: unsupportedSearch(),
    });

    const page = await layer.search({ raw: "budget", scope: ROOM_SCOPE, sort: "recent" }, null, 50);
    expect(page.items[0]?.hasAttachment).toBe(true);
  });

  it("applies a from: filter in the loaded-timeline scan", async () => {
    const room = roomWith([
      messageEvent("$bob", "@bob:agency.gov", "budget here", 100),
      messageEvent("$amy", "@amy:agency.gov", "budget there", 200),
    ]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      getRooms: () => [room],
      search: unsupportedSearch(),
    });

    const page = await layer.search(
      { raw: "from:bob budget", scope: ROOM_SCOPE, sort: "recent" },
      null,
      50,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$bob"]);
  });

  it("applies in: in the loaded-timeline scan (filter-only query, no server call)", async () => {
    // `in:general` with no free text → needle is empty → local scan, scoped to
    // the room the operator resolves to (the other room's hit is excluded).
    const general = roomWithId("!gen:agency.gov", "general", [
      messageEvent("$1", "@bob:agency.gov", "budget here", 100),
    ]);
    const random = roomWithId("!rnd:agency.gov", "random", [
      messageEvent("$2", "@amy:agency.gov", "budget there", 200),
    ]);
    const search = vi.fn();
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRooms: () => [general, random],
      getRoom: (id: string) =>
        id === "!gen:agency.gov" ? general : id === "!rnd:agency.gov" ? random : null,
      search,
    });

    const page = await layer.search(
      { raw: "in:general", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      50,
    );

    expect(search).not.toHaveBeenCalled();
    expect(page.items.map((h) => h.eventId)).toEqual(["$1"]);
  });

  it("returns an empty page for a blank term (no scan)", async () => {
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => roomWith([messageEvent("$1", "@bob:agency.gov", "budget", 1)]),
    });
    await expect(
      layer.search({ raw: "   ", scope: ROOM_SCOPE, sort: "recent" }, null, 50),
    ).resolves.toEqual({ items: [] });
  });

  it("skips redacted and non-message events", async () => {
    const redacted = {
      getType: () => "m.room.message",
      isRedacted: () => true,
      getContent: () => ({ body: "budget secret" }),
      getSender: () => "@bob:agency.gov",
      getTs: () => 1,
      getId: () => "$r",
    } as unknown as MatrixEvent;
    const memberEvent = {
      getType: () => "m.room.member",
      isRedacted: () => false,
      getContent: () => ({ body: "budget" }),
      getSender: () => "@x:agency.gov",
      getTs: () => 2,
      getId: () => "$m",
    } as unknown as MatrixEvent;
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => roomWith([redacted, memberEvent]),
      search: unsupportedSearch(),
    });

    const page = await layer.search({ raw: "budget", scope: ROOM_SCOPE, sort: "recent" }, null, 50);
    expect(page.items).toEqual([]);
  });
});

// ─── Encrypted rooms: client-side index (E2EE, M5 slice 7) ────────────────

/** An encrypted room fake: hasEncryptionStateEvent + a MUTABLE live timeline. */
function encryptedRoom(roomId: string, name: string, events: MatrixEvent[]) {
  const timelineEvents = events;
  const room = {
    roomId,
    name,
    getCanonicalAlias: () => null,
    getMember: () => null,
    hasEncryptionStateEvent: () => true,
    getLiveTimeline: () => ({
      getEvents: () => timelineEvents,
      getState: () => ({ getStateEvents: () => null }),
    }),
  } as unknown as Room;
  return { room, timelineEvents };
}

/** A raw (wire-format) plaintext message event, as `/messages` returns it. */
function rawMessage(id: string, sender: string, body: string, ts: number) {
  return {
    event_id: id,
    type: "m.room.message",
    sender,
    origin_server_ts: ts,
    content: { msgtype: "m.text", body },
  };
}

/** A raw `m.room.encrypted` event; pair with a decryptEventIfNeeded fake. */
function rawEncrypted(id: string, sender: string, ts: number) {
  return {
    event_id: id,
    type: "m.room.encrypted",
    sender,
    origin_server_ts: ts,
    content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "opaque" },
  };
}

const ENC_SCOPE = { kind: "room", id: "!enc:agency.gov" } as const;

/** An /search stub that finds nothing (ciphertext never text-matches). */
const emptyServerSearch = () => vi.fn().mockResolvedValue(searchResponse([]));

describe("WebDataLayer.search — encrypted rooms (client-side index, M5 slice 7)", () => {
  it("finds encrypted-room content from the loaded timeline when the server can't", async () => {
    const { room } = encryptedRoom("!enc:agency.gov", "ops", [
      messageEvent("$s1", "@alice:agency.gov", "the secret plan", 100),
    ]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!enc:agency.gov" ? room : null),
      getRooms: () => [room],
      search: emptyServerSearch(),
    });

    const page = await layer.search({ raw: "secret", scope: ENC_SCOPE, sort: "recent" }, null, 50);

    expect(page.items.map((h) => h.eventId)).toEqual(["$s1"]);
    expect(page.items[0]).toMatchObject({ roomName: "ops", snippet: "the secret plan" });
  });

  it("crawls history beyond the loaded window and resumes across searches", async () => {
    const { room } = encryptedRoom("!enc:agency.gov", "ops", []);
    // 600-event pages: two pages exhaust the per-search crawl budget, so the
    // third page (holding the target) is only reached by the SECOND search.
    const filler = (prefix: string, ts0: number) =>
      Array.from({ length: 600 }, (_, i) =>
        rawMessage(`$${prefix}${String(i)}`, "@a:agency.gov", `filler ${prefix}`, ts0 - i),
      );
    const createMessagesRequest = vi
      .fn()
      .mockResolvedValueOnce({ chunk: filler("a", 100_000), end: "tokA" })
      .mockResolvedValueOnce({ chunk: filler("b", 90_000), end: "tokB" })
      .mockResolvedValueOnce({
        chunk: [rawMessage("$deep", "@a:agency.gov", "the ancient secret", 1)],
      });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
      search: emptyServerSearch(),
      createMessagesRequest,
    });

    const first = await layer.search(
      { raw: "ancient", scope: ENC_SCOPE, sort: "recent" },
      null,
      50,
    );
    expect(first.items).toEqual([]);
    // Budget spent after two pages; the backward token is remembered.
    expect(createMessagesRequest.mock.calls.map((c: unknown[]) => c[1])).toEqual([null, "tokA"]);

    const second = await layer.search(
      { raw: "ancient", scope: ENC_SCOPE, sort: "recent" },
      null,
      50,
    );
    expect(second.items.map((h) => h.eventId)).toEqual(["$deep"]);
    // Resumed from the stored token, and history-start marks the room done.
    expect(createMessagesRequest.mock.calls.map((c: unknown[]) => c[1])).toEqual([
      null,
      "tokA",
      "tokB",
    ]);

    const third = await layer.search(
      { raw: "ancient", scope: ENC_SCOPE, sort: "recent" },
      null,
      50,
    );
    expect(third.items.map((h) => h.eventId)).toEqual(["$deep"]);
    expect(createMessagesRequest).toHaveBeenCalledTimes(3);
  });

  it("decrypts crawled ciphertext into the index", async () => {
    const { room } = encryptedRoom("!enc:agency.gov", "ops", []);
    const createMessagesRequest = vi
      .fn()
      .mockResolvedValue({ chunk: [rawEncrypted("$e1", "@alice:agency.gov", 50)] });
    // Simulate the crypto stack decrypting in place (sets the clear event).
    const decryptEventIfNeeded = vi.fn((ev: MatrixEvent) => {
      (ev as unknown as { clearEvent?: object }).clearEvent = {
        type: "m.room.message",
        content: { msgtype: "m.text", body: "decrypted secret plans" },
      };
      return Promise.resolve();
    });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
      search: emptyServerSearch(),
      createMessagesRequest,
      decryptEventIfNeeded,
    });

    const page = await layer.search(
      { raw: "decrypted", scope: ENC_SCOPE, sort: "recent" },
      null,
      50,
    );

    expect(decryptEventIfNeeded).toHaveBeenCalledTimes(1);
    expect(page.items.map((h) => h.eventId)).toEqual(["$e1"]);
    expect(page.items[0]?.snippet).toBe("decrypted secret plans");
  });

  it("chains index hits after the last server page and pages them with e: cursors", async () => {
    const { room } = encryptedRoom("!enc:agency.gov", "ops", [
      messageEvent("$i400", "@alice:agency.gov", "budget draft v3", 400),
      messageEvent("$i300", "@alice:agency.gov", "budget draft v2", 300),
      messageEvent("$i200", "@alice:agency.gov", "budget draft v1", 200),
    ]);
    // One unencrypted server hit, no next_batch (the server's only page).
    const search = vi.fn().mockResolvedValue(
      searchResponse([
        searchResult({
          id: "$srv",
          roomId: "!plain:agency.gov",
          sender: "@bob:agency.gov",
          body: "final budget",
          ts: 500,
        }),
      ]),
    );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!enc:agency.gov" ? room : null),
      getRooms: () => [room],
      search,
    });

    const first = await layer.search(
      { raw: "budget", scope: GLOBAL_SCOPE, sort: "recent" },
      null,
      2,
    );
    expect(first.items.map((h) => h.eventId)).toEqual(["$srv", "$i400"]);
    expect(first.nextCursor).toBe("e:1");

    const second = await layer.search(
      { raw: "budget", scope: GLOBAL_SCOPE, sort: "recent" },
      "e:1",
      2,
    );
    expect(second.items.map((h) => h.eventId)).toEqual(["$i300", "$i200"]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("merges deduped index hits into the local scan for filter-only queries", async () => {
    const { room } = encryptedRoom("!enc:agency.gov", "ops", [
      messageEvent("$live", "@alice:agency.gov", "current note", 100),
    ]);
    const createMessagesRequest = vi
      .fn()
      .mockResolvedValue({ chunk: [rawMessage("$old", "@alice:agency.gov", "old note", 50)] });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
      search: emptyServerSearch(),
      createMessagesRequest,
    });

    // Filter-only (no text term) → local path; the loaded event must appear
    // once (not doubled via the index) and crawled history joins it.
    const page = await layer.search(
      { raw: "from:@alice:agency.gov", scope: ENC_SCOPE, sort: "recent" },
      null,
      50,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$live", "$old"]);
  });

  it("falls back to fuzzy matching over the index when nothing matches exactly", async () => {
    const { room } = encryptedRoom("!enc:agency.gov", "ops", []);
    const createMessagesRequest = vi.fn().mockResolvedValue({
      chunk: [rawMessage("$b", "@alice:agency.gov", "the budget spreadsheet", 60)],
    });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
      search: emptyServerSearch(),
      createMessagesRequest,
    });

    const page = await layer.search({ raw: "buget", scope: ENC_SCOPE, sort: "recent" }, null, 50);
    expect(page.items.map((h) => h.eventId)).toEqual(["$b"]);
    expect(page.items[0]?.fuzzy).toBe(true);
  });

  it("does not repopulate a logged-out session's index from an in-flight crawl", async () => {
    // A crawl page can be in flight when logout clears the index; its response
    // must be DROPPED, not indexed — otherwise the old session's decrypted
    // bodies reappear for the next same-browser sign-in.
    const { room } = encryptedRoom("!enc:agency.gov", "ops", []);
    const createMessagesRequest = vi
      .fn()
      // First page: logout completes while the request is outstanding.
      .mockImplementationOnce(async () => {
        await layer.logout();
        return { chunk: [rawMessage("$stale", "@alice:agency.gov", "old secret", 50)] };
      })
      // Any later crawl (the next session's) finds no history.
      .mockResolvedValue({ chunk: [] });
    const client = {
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
      search: emptyServerSearch(),
      createMessagesRequest,
      stopClient: () => undefined,
      logout: () => Promise.resolve({}),
    };
    const layer = loggedInLayer(client);

    // The old session's search rides over the logout; whatever it returns, the
    // stale chunk must not stick in the index.
    await layer.search({ raw: "secret", scope: ENC_SCOPE, sort: "recent" }, null, 50);

    // Next session on the same layer: nothing from the aborted crawl survives.
    const internal = layer as unknown as { client: unknown; session: unknown };
    internal.client = client;
    internal.session = SESSION;
    const next = await layer.search({ raw: "secret", scope: ENC_SCOPE, sort: "recent" }, null, 50);
    expect(next.items).toHaveLength(0);
  });

  it("does not repopulate the local-search SNAPSHOT after a mid-search logout (S4)", async () => {
    // The filter-only/local path caches its (decrypted) hit set for cursor
    // paging. A logout during the crawl clears that cache — the post-await write
    // must NOT bring it back, or the next session could page the old bodies.
    const { room } = encryptedRoom("!enc:agency.gov", "ops", [
      messageEvent("$a2", "@alice:agency.gov", "second note", 200),
      messageEvent("$a1", "@alice:agency.gov", "first note", 100),
    ]);
    const createMessagesRequest = vi.fn().mockImplementationOnce(async () => {
      await layer.logout(); // teardown clears the snapshot mid-crawl
      return { chunk: [] };
    });
    const client = {
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
      search: emptyServerSearch(),
      createMessagesRequest,
      stopClient: () => undefined,
      logout: () => Promise.resolve({}),
    };
    const layer = loggedInLayer(client);

    // Filter-only query → local (l:) path; page size 1 so it would paginate.
    const q = { raw: "from:@alice:agency.gov", scope: ENC_SCOPE, sort: "recent" } as const;
    await layer.search(q, null, 1);

    // Re-attach a session and page the cursor. If the snapshot had been
    // repopulated, "l:1" would serve the retired session's second hit.
    const internal = layer as unknown as { client: unknown; session: unknown };
    internal.client = { ...client, getRooms: () => [], getRoom: () => null };
    internal.session = SESSION;
    const page2 = await layer.search(q, "l:1", 1);
    expect(page2.items).toHaveLength(0);
  });

  it("clears the index on logout so nothing leaks into the next session", async () => {
    const { room, timelineEvents } = encryptedRoom("!enc:agency.gov", "ops", [
      messageEvent("$s1", "@alice:agency.gov", "the secret plan", 100),
    ]);
    const client = {
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
      search: emptyServerSearch(),
      stopClient: () => undefined,
      logout: () => Promise.resolve({}),
    };
    const layer = loggedInLayer(client);

    // Seed the index, then empty the live timeline: hits now come from the
    // index alone (this is the leak a logout must close).
    await layer.search({ raw: "secret", scope: ENC_SCOPE, sort: "recent" }, null, 50);
    timelineEvents.length = 0;
    const fromIndex = await layer.search(
      { raw: "secret", scope: ENC_SCOPE, sort: "recent" },
      null,
      50,
    );
    expect(fromIndex.items).toHaveLength(1);

    await layer.logout();

    // Next session on the same layer: the previous account's index is gone.
    const internal = layer as unknown as { client: unknown; session: unknown };
    internal.client = client;
    internal.session = SESSION;
    const afterLogout = await layer.search(
      { raw: "secret", scope: ENC_SCOPE, sort: "recent" },
      null,
      50,
    );
    expect(afterLogout.items).toHaveLength(0);
  });
});

describe("WebDataLayer.search — cursor pages slice a cached snapshot (PERF-2)", () => {
  /** A room whose live timeline is mutable and whose reads are counted. */
  function countingRoom(events: MatrixEvent[]) {
    const getEvents = vi.fn(() => events);
    const room = {
      roomId: "!r:agency.gov",
      name: "general",
      getCanonicalAlias: () => null,
      getMember: () => null,
      getAvatarUrl: () => null,
      getMxcAvatarUrl: () => undefined,
      getJoinedMemberCount: () => 1,
      getLiveTimeline: () => ({
        getEvents,
        getState: () => ({ getStateEvents: () => null }),
      }),
    } as unknown as Room;
    return { room, getEvents, events };
  }

  it("keeps two queries' snapshots apart when a delimiter join would confuse them", async () => {
    // A scope id is an unconstrained string, and so is what the user types.
    // These two searches produce the SAME `${backend}|${raw}|${kind}:${id}`
    // string — the boundary between query text and scope simply moves.
    const SHARED = "!a:agency.gov|room:!b:agency.gov";
    const scanned = roomWithId("!a:agency.gov", "alpha", [
      messageEvent("$a2", "@alice:agency.gov", "from room a", 200),
      messageEvent("$a1", "@alice:agency.gov", "also room a", 100),
    ]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === SHARED ? scanned : null),
      getRooms: () => [scanned],
    });

    const first = {
      raw: "from:@alice:agency.gov",
      scope: { kind: "room", id: SHARED },
      sort: "recent",
    } as const;
    const second = {
      // The same sender filter with the scope's first half glued on: still
      // filter-only, so it also takes the l: backend and also caches.
      raw: "from:@alice:agency.gov|room:!a:agency.gov",
      scope: { kind: "room", id: "!b:agency.gov" },
      sort: "recent",
    } as const;

    const firstPage = await layer.search(first, null, 1);
    expect(firstPage.items.map((h) => h.eventId)).toEqual(["$a2"]);
    expect(firstPage.nextCursor).toBe("l:1");

    // The second query overwrites the single snapshot slot.
    await layer.search(second, null, 1);

    // Resuming the FIRST cursor must serve the first query's own snapshot. On a
    // colliding key it reads the second's instead — a page belonging to a
    // different query, and potentially a scope this search never asked about.
    const resumed = await layer.search(first, "l:1", 5);
    expect(resumed.items.map((h) => h.eventId)).toEqual(["$a1"]);
  });

  it("keeps a room scope's snapshot apart from a space scope with the same id", async () => {
    // A Matrix space IS a room, so one id is legitimately searchable both ways:
    // `room` scans that room's own timeline, `space` scans its children. Same
    // id, different hits — so the key needs the kind, not only the id.
    const SHARED = "!s:agency.gov";
    const child = roomWithId("!c:agency.gov", "child", [
      messageEvent("$c2", "@alice:agency.gov", "in the child", 400),
      messageEvent("$c1", "@alice:agency.gov", "also the child", 300),
    ]);
    const ownEvents = [
      messageEvent("$s2", "@alice:agency.gov", "in the space itself", 200),
      messageEvent("$s1", "@alice:agency.gov", "also the space", 100),
    ];
    const space = {
      roomId: SHARED,
      name: "space",
      getCanonicalAlias: () => null,
      isSpaceRoom: () => true,
      getMember: () => null,
      getAvatarUrl: () => null,
      getLiveTimeline: () => ({
        getEvents: () => ownEvents,
        getState: () => ({
          getStateEvents: (type: string, key?: string) => {
            if (type === "m.space.child")
              return [
                {
                  getStateKey: () => "!c:agency.gov",
                  getContent: () => ({ via: ["agency.gov"] }),
                },
              ];
            if (type === "m.room.create") return key === undefined ? [{}] : {};
            return key === undefined ? [] : null;
          },
        }),
      }),
    } as unknown as Room;
    const byId = new Map<string, Room>([
      [SHARED, space],
      ["!c:agency.gov", child],
    ]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => byId.get(id) ?? null,
      getRooms: () => [space, child],
    });

    const q = { raw: "from:@alice:agency.gov", sort: "recent" } as const;
    const asRoom = await layer.search({ ...q, scope: { kind: "room", id: SHARED } }, null, 1);
    expect(asRoom.items.map((h) => h.eventId)).toEqual(["$s2"]);
    expect(asRoom.nextCursor).toBe("l:1");

    // The space search finds the CHILD's messages, and overwrites the single
    // snapshot slot.
    const asSpace = await layer.search({ ...q, scope: { kind: "space", id: SHARED } }, null, 1);
    expect(asSpace.items.map((h) => h.eventId)).toEqual(["$c2"]);

    // Dropping `kind` from the key makes these one entry, and the room cursor
    // then pages through the space's children instead of the room's own
    // messages.
    const resumed = await layer.search({ ...q, scope: { kind: "room", id: SHARED } }, "l:1", 5);
    expect(resumed.items.map((h) => h.eventId)).toEqual(["$s1"]);
  });

  it("resumes the same snapshot for a scope built in a different property order", async () => {
    const { room, getEvents, events } = countingRoom([
      messageEvent("$3", "@alice:agency.gov", "note three", 300),
      messageEvent("$2", "@alice:agency.gov", "note two", 200),
      messageEvent("$1", "@alice:agency.gov", "note one", 100),
    ]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
    });

    // The SAME scope, written the other way round. Two call sites building the
    // literal in different orders is an ordinary thing to happen.
    const first = await layer.search(
      {
        raw: "from:@alice:agency.gov",
        scope: { kind: "room", id: "!r:agency.gov" },
        sort: "recent",
      },
      null,
      2,
    );
    expect(first.nextCursor).toBe("l:2");
    const scansAfterFirst = getEvents.mock.calls.length;

    // A message lands between pages, as one does.
    events.unshift(messageEvent("$4", "@alice:agency.gov", "note four", 400));
    const second = await layer.search(
      {
        raw: "from:@alice:agency.gov",
        scope: { id: "!r:agency.gov", kind: "room" },
        sort: "recent",
      },
      "l:2",
      2,
    );

    // Serializing the scope OBJECT makes these two keys different strings, so
    // the resume misses and rescans — and the page it returns is computed from
    // a list the new message has already shifted, which is the duplicate-or-
    // skip the snapshot exists to prevent.
    expect(second.items.map((h) => h.eventId)).toEqual(["$1"]);
    expect(getEvents.mock.calls.length).toBe(scansAfterFirst);
  });

  it("pages the l: snapshot without re-scanning, stable against live inserts", async () => {
    const { room, getEvents, events } = countingRoom([
      messageEvent("$3", "@alice:agency.gov", "note three", 300),
      messageEvent("$2", "@alice:agency.gov", "note two", 200),
      messageEvent("$1", "@alice:agency.gov", "note one", 100),
    ]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
    });

    // Filter-only query → the local (l:) backend.
    const q = { raw: "from:@alice:agency.gov", scope: ROOM_SCOPE, sort: "recent" } as const;
    const first = await layer.search(q, null, 2);
    expect(first.items.map((h) => h.eventId)).toEqual(["$3", "$2"]);
    expect(first.nextCursor).toBe("l:2");
    const scansAfterFirst = getEvents.mock.calls.length;

    // A new message lands between pages; the snapshot must not shift.
    events.unshift(messageEvent("$4", "@alice:agency.gov", "note four", 400));
    const second = await layer.search(q, "l:2", 2);
    expect(second.items.map((h) => h.eventId)).toEqual(["$1"]);
    // …and the cursor page never re-scanned the timeline.
    expect(getEvents.mock.calls.length).toBe(scansAfterFirst);

    // A FRESH first-page search recomputes and sees the new message.
    const fresh = await layer.search(q, null, 10);
    expect(fresh.items[0]?.eventId).toBe("$4");
  });

  it("pages e: chains from the snapshot too (no crawl bookkeeping, no shift)", async () => {
    const { room, timelineEvents } = encryptedRoom("!enc:agency.gov", "ops", [
      messageEvent("$i300", "@alice:agency.gov", "budget v3", 300),
      messageEvent("$i200", "@alice:agency.gov", "budget v2", 200),
      messageEvent("$i100", "@alice:agency.gov", "budget v1", 100),
    ]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!enc:agency.gov" ? room : null),
      getRooms: () => [room],
      search: emptyServerSearch(),
    });

    const q = { raw: "budget", scope: ENC_SCOPE, sort: "recent" } as const;
    const first = await layer.search(q, null, 2);
    expect(first.items.map((h) => h.eventId)).toEqual(["$i300", "$i200"]);
    expect(first.nextCursor).toBe("e:2");

    // A newer live message must not shift the in-flight pagination.
    timelineEvents.unshift(messageEvent("$i400", "@alice:agency.gov", "budget v4", 400));
    const second = await layer.search(q, "e:2", 2);
    expect(second.items.map((h) => h.eventId)).toEqual(["$i100"]);
  });

  it("clears the snapshot on logout (cached hits hold message bodies)", async () => {
    const { room, events } = countingRoom([
      messageEvent("$s", "@alice:agency.gov", "the secret note", 100),
    ]);
    const client = {
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
      stopClient: () => undefined,
      logout: () => Promise.resolve({}),
    };
    const layer = loggedInLayer(client);
    const q = { raw: "from:@alice:agency.gov", scope: ROOM_SCOPE, sort: "recent" } as const;
    const first = await layer.search(q, null, 1);
    expect(first.items).toHaveLength(1);

    await layer.logout();
    events.length = 0; // the next session's corpus is empty
    const internal = layer as unknown as { client: unknown; session: unknown };
    internal.client = client;
    internal.session = SESSION;

    // A stale cursor after the account switch must recompute from the CURRENT
    // corpus, never serve the previous session's cached bodies.
    const afterLogout = await layer.search(q, "l:0", 10);
    expect(afterLogout.items).toHaveLength(0);
  });

  it("never lets one scope's cursor reuse another scope's snapshot (same raw query)", async () => {
    // Same query text under space:A, space:B, and global are DIFFERENT result
    // sets — the cache key must carry the full scope discriminator, or a
    // cursor resumed after another scope's first-page search serves its hits.
    const { room, getEvents } = countingRoom([
      messageEvent("$2", "@alice:agency.gov", "note two", 200),
      messageEvent("$1", "@alice:agency.gov", "note one", 100),
    ]);
    // Two REAL spaces, both containing the counting room — so space:A and
    // space:B genuinely scan the same corpus and only the cache key differs.
    const spaceA = spaceRoomStub("!a:agency.gov", "Space A", ["!r:agency.gov"]);
    const spaceB = spaceRoomStub("!b:agency.gov", "Space B", ["!r:agency.gov"]);
    const byId = new Map([
      ["!r:agency.gov", room],
      ["!a:agency.gov", spaceA],
      ["!b:agency.gov", spaceB],
    ]);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => byId.get(id) ?? null,
      getRooms: () => [room, spaceA, spaceB],
    });
    const raw = "from:@alice:agency.gov";

    // First pages for space:A, then space:B — B's snapshot is stored last.
    await layer.search(
      { raw, scope: { kind: "space", id: "!a:agency.gov" }, sort: "recent" },
      null,
      1,
    );
    await layer.search(
      { raw, scope: { kind: "space", id: "!b:agency.gov" }, sort: "recent" },
      null,
      1,
    );
    const scansAfterFirstPages = getEvents.mock.calls.length;

    // Resuming space:A's cursor must MISS (recompute), not slice B's snapshot…
    await layer.search(
      { raw, scope: { kind: "space", id: "!a:agency.gov" }, sort: "recent" },
      "l:1",
      1,
    );
    expect(getEvents.mock.calls.length).toBeGreaterThan(scansAfterFirstPages);

    // …and a global cursor is a third distinct scope, not an alias of a space.
    const scansAfterSpaceCursor = getEvents.mock.calls.length;
    await layer.search({ raw, scope: GLOBAL_SCOPE, sort: "recent" }, "l:1", 1);
    expect(getEvents.mock.calls.length).toBeGreaterThan(scansAfterSpaceCursor);
  });
});

describe("WebDataLayer.search — space-kind scope narrows to the space's children", () => {
  function spaceWorld() {
    const child = roomWithId("!child:agency.gov", "child-room", [
      messageEvent("$in", "@alice:agency.gov", "budget inside", 200),
    ]);
    const outside = roomWithId("!outside:agency.gov", "outside-room", [
      messageEvent("$out", "@alice:agency.gov", "budget outside", 300),
    ]);
    const space = spaceRoomStub("!space:agency.gov", "Ops Space", ["!child:agency.gov"]);
    const byId = new Map<string, Room>([
      ["!child:agency.gov", child],
      ["!outside:agency.gov", outside],
      ["!space:agency.gov", space],
    ]);
    return {
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => byId.get(id) ?? null,
      getRooms: () => [child, outside, space],
    };
  }

  it("scopes the local scan to the space's direct children", async () => {
    const layer = loggedInLayer(spaceWorld());
    // Filter-only → the l: backend; only the child room's hit may surface.
    const page = await layer.search(
      {
        raw: "from:@alice:agency.gov",
        scope: { kind: "space", id: "!space:agency.gov" },
        sort: "recent",
      },
      null,
      10,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$in"]);
  });

  it("passes the space's children as the server rooms filter for text queries", async () => {
    const search = vi.fn().mockResolvedValue(searchResponse([]));
    const layer = loggedInLayer({ ...spaceWorld(), search });
    await layer.search(
      { raw: "budget", scope: { kind: "space", id: "!space:agency.gov" }, sort: "recent" },
      null,
      10,
    );
    expect(firstSearchBody(search).filter?.rooms).toEqual(["!child:agency.gov"]);
  });

  it("returns no results for an unknown space without asking the server", async () => {
    const search = vi.fn();
    const layer = loggedInLayer({ ...spaceWorld(), search });
    const page = await layer.search(
      { raw: "budget", scope: { kind: "space", id: "!missing:agency.gov" }, sort: "recent" },
      null,
      10,
    );
    expect(page.items).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });
});
