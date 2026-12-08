import { describe, expect, it, vi } from "vitest";
import { authorize, RoomNotConnected, type AclRow, type Resolvers } from "./acl.js";
import { createFakeStore } from "./fake-store.js";
import { createMembershipCheck } from "./membership.js";
import { createRoomConnector } from "./rooms.js";
import { createHandler, type HandlerDeps } from "./server.js";
import { createTickets } from "./ticket.js";

const OWNER = "@owner:agency.gov";
const ALICE = "@alice:agency.gov";
const CONNECTED = "!connected:agency.gov";
const UNREADABLE = "!unreadable:agency.gov";
const answering = (status: number, body: unknown = {}) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));
const service = { homeserver: "http://hs", serviceToken: "t" };

describe("room connector", () => {
  it("joins once for concurrent callers", async () => {
    const fetchImpl = answering(200);
    const connect = createRoomConnector({ ...service, fetchImpl });
    expect(await Promise.all([connect(CONNECTED), connect(CONNECTED)])).toEqual([true, true]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("separates no invite from an outage", async () => {
    expect(await createRoomConnector({ ...service, fetchImpl: answering(403) })(UNREADABLE)).toBe(
      false,
    );
    await expect(
      createRoomConnector({ ...service, fetchImpl: answering(500) })(UNREADABLE),
    ).rejects.toThrow("500");
  });
});

describe("membership check", () => {
  it("reports a 403 as a room the service is not in, and nothing else", async () => {
    await expect(
      createMembershipCheck({ ...service, fetchImpl: answering(403) })(ALICE, UNREADABLE),
    ).rejects.toBeInstanceOf(RoomNotConnected);
    await expect(
      createMembershipCheck({ ...service, fetchImpl: answering(500) })(ALICE, UNREADABLE),
    ).rejects.not.toBeInstanceOf(RoomNotConnected);
  });
});

const resolvers: Resolvers = {
  isJoined: async (_mxid, roomId) => {
    if (roomId === UNREADABLE) throw new RoomNotConnected(roomId);
    return roomId === CONNECTED;
  },
  groupsOf: async () => null,
};

describe("authorize with an unreadable room", () => {
  const doc = { docId: "d", ownerMxid: OWNER } as never;
  const unreadable = {
    principal: { kind: "room", roomId: UNREADABLE },
    capability: "edit",
  } as AclRow;

  it("lets another sufficient grant win", async () => {
    const rows = [
      unreadable,
      { principal: { kind: "user", mxid: ALICE }, capability: "view" } as AclRow,
    ];
    expect(await authorize(doc, rows, { mxid: ALICE }, "view", resolvers)).toBe("view");
  });

  it("stays unavailable, never denied, when nothing else grants", async () => {
    await expect(
      authorize(doc, [unreadable], { mxid: ALICE }, "view", resolvers),
    ).rejects.toBeInstanceOf(RoomNotConnected);
  });
});

describe("room documents", () => {
  const setup = async (over: Partial<HandlerDeps> = {}) => {
    const store = createFakeStore();
    const tickets = createTickets(Buffer.alloc(32, 5));
    for (const [docId, roomId] of [
      ["good", CONNECTED],
      ["bad", UNREADABLE],
    ] as const) {
      await store.createDocument({
        docId,
        ownerMxid: OWNER,
        kind: "doc",
        title: docId,
        sessionKey: "",
      });
      await store.grant(docId, { kind: "room", roomId }, "edit", OWNER);
    }
    const handler = createHandler({
      store,
      tickets,
      resolvers,
      verifyMatrixToken: async (token) => token,
      appOrigin: "https://app.test",
      linkSharingEnabled: false,
      audit: () => undefined,
      ...over,
    });
    const call = async (user: string, method: string, path: string, body?: unknown) => {
      const send = async (authorization: string, m: string, p: string, b?: unknown) => {
        let code = 0;
        let out = "";
        const req = Object.assign(
          (async function* () {
            if (b !== undefined) yield Buffer.from(JSON.stringify(b));
          })(),
          { method: m, url: p, headers: { authorization } },
        );
        const res = {
          writeHead: (c: number) => {
            code = c;
          },
          end: (s?: string) => {
            out = s ?? "";
          },
        };
        await handler(req as never, res as never);
        return { code, json: JSON.parse(out) };
      };
      const minted = await send(`Bearer ${user}`, "POST", "/workspace/_gateway/session");
      return send(`Bearer ${minted.json.ticket as string}`, method, path, body);
    };
    return { call, store };
  };

  it("lists readable documents when another room cannot be read", async () => {
    const { call } = await setup();
    const res = await call(ALICE, "GET", "/workspace/docs");
    expect(res.code).toBe(200);
    expect(res.json.documents.map((d: { docId: string }) => d.docId)).toEqual(["good"]);
  });

  it("accepts a pending invite when a room's documents are listed", async () => {
    let joined = false;
    const { call } = await setup({
      resolvers: {
        ...resolvers,
        isJoined: async (_mxid, roomId) => {
          if (roomId === UNREADABLE && !joined) throw new RoomNotConnected(roomId);
          return true;
        },
      },
      connectRoom: async () => (joined = true),
    });
    const res = await call(ALICE, "GET", `/workspace/docs?room=${encodeURIComponent(UNREADABLE)}`);
    expect(res.code).toBe(200);
    expect(res.json.documents.map((d: { docId: string }) => d.docId)).toEqual(["bad"]);
  });

  it("refuses to share with a room the service cannot enter", async () => {
    const { call, store } = await setup({ connectRoom: async () => false });
    const before = (await store.listAcl("good")).length;
    const res = await call(OWNER, "POST", "/workspace/docs/good/acl", {
      principal: { kind: "room", value: "!other:agency.gov" },
      capability: "edit",
    });
    expect(res.code).toBe(409);
    expect(await store.listAcl("good")).toHaveLength(before);
  });
});
