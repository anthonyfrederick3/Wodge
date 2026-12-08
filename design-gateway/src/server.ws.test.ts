import { once } from "node:events";
import { EventEmitter } from "node:events";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { grantFingerprint, type GrantLike } from "./grant.js";
import type { ProxyDeps } from "./proxy.js";
import { start, type ServerConfig } from "./server.js";
import { createTickets } from "./ticket.js";

/**
 * The WebSocket wiring end to end: a real client socket, through the gateway,
 * to a fake upstream. The classifier is unit-tested next door; this proves the
 * transport actually consults it, buffers correctly, and closes on revocation.
 */

const KEY = Buffer.alloc(32, 7);
const ROOT = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const TEAM = "33333333-3333-3333-3333-333333333333";
const USER = "@alice:example.org";
const ROOM = "!room:example.org";
const BOARD = `${ROOM}|b1`;

const tickets = createTickets({ key: KEY, ttlMs: 60_000 });

const readable = (caps: readonly string[] = ["view", "edit"]): GrantLike => ({
  allowed: true,
  capabilities: new Set(caps),
  canManage: false,
  lifecycle: "active",
});

const ticketFor = (g: GrantLike = readable()): string =>
  tickets.issue({
    userId: USER,
    boardId: BOARD,
    root: ROOT,
    teamId: TEAM,
    capabilities: [...g.capabilities],
    grantFingerprint: grantFingerprint({ userId: USER, roomId: ROOM, resourceId: BOARD }, g),
    mappingVersion: "mv-1",
  }).token;

const frame = (type: string, fileId?: string): string => {
  const pairs = ["~:type", `~:${type}`];
  if (fileId !== undefined) pairs.push("~:file-id", `~u${fileId}`);
  return JSON.stringify(["^ ", ...pairs]);
};

/** A stand-in for the upstream Penpot socket, recording what the gateway relays. */
class FakeUpstream extends EventEmitter {
  readonly sent: string[] = [];
  readonly authorization: string | undefined;
  constructor(authorization: string | undefined) {
    super();
    this.authorization = authorization;
    setImmediate(() => this.emit("open"));
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.emit("close");
  }
}

const freePort = async (): Promise<number> => {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, resolve));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
};

interface Harness {
  readonly server: { close: () => Promise<void> };
  readonly upstreams: FakeUpstream[];
  readonly port: number;
  readonly grades: { userId: string; fresh: boolean }[];
}

const started: Harness[] = [];
afterEach(async () => {
  while (started.length > 0) await started.pop()?.server.close();
});

const harness = async (over: Partial<ProxyDeps> = {}): Promise<Harness> => {
  const port = await freePort();
  const upstreams: FakeUpstream[] = [];
  const grades: { userId: string; fresh: boolean }[] = [];
  const proxy = {
    tickets,
    grade: async (userId: string, _boardId: string, opts: { fresh: boolean }) => {
      grades.push({ userId, fresh: opts.fresh });
      return readable();
    },
    mappingVersion: async () => "mv-1",
    roomOf: () => ROOM,
    credentialFor: async () => "penpot-credential",
    forward: async () => ({ status: 200, headers: {}, body: "" }),
    ...over,
  } as ProxyDeps;

  const config: ServerConfig = {
    port,
    mint: {} as ServerConfig["mint"],
    proxy,
    upstreamOrigin: "http://unused",
    upstreamWsOrigin: "ws://unused",
    wsRevalidateMs: 40,
    assetOwner: async () => undefined,
    wsConnect: (_url, headers) => {
      const up = new FakeUpstream(headers["authorization"]);
      upstreams.push(up);
      return up as unknown as WebSocket;
    },
  };
  const server = start(config);
  const h: Harness = { server, upstreams, port, grades };
  started.push(h);
  return h;
};

const connect = (port: number, ticket: string): WebSocket =>
  new WebSocket(`ws://127.0.0.1:${String(port)}/ws/notifications`, [
    `design.ticket.${ticket}`,
    "design.v1",
  ]);

describe("websocket scope enforcement", () => {
  it("relays a subscribe to the ticket's file and drops a subscribe to another", async () => {
    const h = await harness();
    const client = connect(h.port, ticketFor());
    await once(client, "open");
    client.send(frame("subscribe-file", ROOT));
    client.send(frame("subscribe-file", OTHER));
    // Let the frames flush through the gateway to the upstream.
    await new Promise((r) => setTimeout(r, 60));

    const up = h.upstreams[0];
    expect(up).toBeDefined();
    expect(up?.sent).toContain(frame("subscribe-file", ROOT));
    expect(up?.sent).not.toContain(frame("subscribe-file", OTHER));
    client.close();
  });

  it("injects the server credential upstream, never anything the client sent", async () => {
    const h = await harness();
    const client = connect(h.port, ticketFor());
    await once(client, "open");
    await new Promise((r) => setTimeout(r, 20));
    expect(h.upstreams[0]?.authorization).toBe("Bearer penpot-credential");
    client.close();
  });

  it("selects the fixed subprotocol, not an echo of the ticket", async () => {
    const h = await harness();
    const client = connect(h.port, ticketFor());
    await once(client, "open");
    expect(client.protocol).toBe("design.v1");
    client.close();
  });
});

describe("websocket authentication", () => {
  it("refuses an upgrade with no ticket", async () => {
    const h = await harness();
    const client = new WebSocket(`ws://127.0.0.1:${String(h.port)}/ws/notifications`);
    const [err] = (await once(client, "error")) as [Error];
    expect(err).toBeInstanceOf(Error);
  });

  it("refuses an upgrade with a forged ticket", async () => {
    const h = await harness();
    const forged = createTickets({ key: Buffer.alloc(32, 9), ttlMs: 60_000 });
    const client = connect(
      h.port,
      forged.issue({
        userId: USER,
        boardId: BOARD,
        root: ROOT,
        teamId: TEAM,
        capabilities: ["view"],
        grantFingerprint: "x",
        mappingVersion: "mv-1",
      }).token,
    );
    const [err] = (await once(client, "error")) as [Error];
    expect(err).toBeInstanceOf(Error);
  });
});

describe("websocket ticket expiry", () => {
  it("closes the socket once the ticket expires, independent of grading", async () => {
    // A short-lived ticket instance the server verifies with; the grant stays
    // readable throughout, so only the ticket's own expiry can close this. The
    // TTL outlasts the handshake (so `open` fires) but expires before a later
    // revalidation tick (every 40ms) re-verifies it.
    const shortTickets = createTickets({ key: KEY, ttlMs: 150 });
    const g = readable();
    const shortTicket = shortTickets.issue({
      userId: USER,
      boardId: BOARD,
      root: ROOT,
      teamId: TEAM,
      capabilities: [...g.capabilities],
      grantFingerprint: grantFingerprint({ userId: USER, roomId: ROOM, resourceId: BOARD }, g),
      mappingVersion: "mv-1",
    }).token;
    const h = await harness({ tickets: shortTickets });
    const client = connect(h.port, shortTicket);
    await once(client, "open");
    // The revalidation tick (40ms) re-verifies the ticket, which is now expired.
    const [code] = (await once(client, "close")) as [number];
    expect(code).toBe(4401);
  });
});

describe("websocket live revocation", () => {
  it("closes the socket once the live grant drops read", async () => {
    let allowed = true;
    const h = await harness({
      grade: async () =>
        allowed
          ? readable()
          : { allowed: false, capabilities: new Set(), canManage: false, lifecycle: "active" },
    });
    const client = connect(h.port, ticketFor());
    await once(client, "open");
    allowed = false; // revoke; the next revalidation tick (40ms) must close it
    const [code] = (await once(client, "close")) as [number];
    expect(code).toBe(4403);
  });
});
