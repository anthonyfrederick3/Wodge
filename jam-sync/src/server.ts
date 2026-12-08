import { createServer } from "node:http";
import type { Readable } from "node:stream";
import { Pool } from "pg";
import { WebSocketServer, type WebSocket } from "ws";
import { createAclBridge, readBoardLifecycle } from "chat-acl-bridge";
// A deep import, deliberately: the bridge OBJECT grades users and needs a user
// to grade, while the sweep asks about boards with no user in the question.
// `readBoardLifecycle` is the same service-token read the bridge composes, and
// the package publishes no `exports` map, so its module path is public surface.

import { createAuthoriser } from "./authorise.js";
import { handleConnection, SELECTED_PROTOCOL, type JamSocket } from "./connection.js";
import { createRoomJoiner } from "./join.js";
import { createLifecycle } from "./lifecycle.js";
import { createMintHandler } from "./mint.js";
import { createJamRooms } from "./rooms.js";
import { createStore } from "./store.js";
import { createTickets } from "./ticket.js";

/**
 * Composition, and nothing else.
 *
 * Every behaviour this file wires together is tested where it lives — tickets,
 * mint, authorisation, rooms, connection, store — against fakes that stop at the
 * pool and the homeserver. What remains here is construction order, configuration
 * reading, and the two HTTP routes, kept thin enough that reading it IS the
 * review.
 */

export interface ServerConfig {
  readonly port: number;
  readonly homeserverUrl: string;
  /** The relay's OWN Matrix credential. Never a user's. */
  readonly serviceToken: string;
  readonly databaseUrl: string;
  /**
   * Ticket lifetime. Short by default: a ticket is redeemed within one round
   * trip of being minted, so this bounds a leaked ticket's usefulness, not a
   * user's session.
   */
  readonly ticketTtlMs?: number;
  /** Grade cache TTL, and therefore the revalidation cadence. */
  readonly aclTtlMs?: number;
  readonly capabilities?: { managerPowerLevel: number; editPowerLevel: number };
  /**
   * How long deleted board data survives before the purge. Defaults to
   * `DEFAULT_RETENTION_MS` (30 days) — the rationale lives in `lifecycle.ts`
   * and the README.
   */
  readonly retentionMs?: number;
  /** Cadence of the lifecycle and retention sweeps. */
  readonly sweepIntervalMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * 15 minutes. The sweep bounds how long a deleted board's row waits for its
 * stamp, not how fast anything is destroyed — the retention window does that —
 * so the cadence only needs to be small next to the window, and cheap next to
 * the homeserver it polls.
 */
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Rooms the lifecycle sweep could not read, for the health endpoint.
 *
 * Replaced wholesale after every sweep. A room here is NEVER evidence about its
 * boards — it is the service unable to look. A merely-pending invite no longer
 * lands a room here (the sweep accepts it and reads on); what remains is a room
 * with NO invite to accept — the operator re-invites from Chat's board list,
 * and the next sweep observes the fix.
 */
export interface HealthState {
  inaccessibleRooms: readonly string[];
}

/**
 * Refuse to start with credentials the homeserver rejects.
 *
 * A misconfiguration, not a state of the world: serving on with an identity the
 * homeserver refuses would make every lifecycle sweep inconclusive forever, and
 * deletion would silently never happen. UNREADABLE ROOMS are the opposite case —
 * per-room, recoverable, served around — and refusing to start on those would
 * turn one room's missing invite into a full outage at the next restart.
 */
export const verifyServiceCredentials = async (
  homeserverUrl: string,
  serviceToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> => {
  const res = await fetchImpl(`${homeserverUrl}/_matrix/client/v3/account/whoami`, {
    headers: { Authorization: `Bearer ${serviceToken}` },
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error("The service credentials were rejected by the homeserver");
  }
  if (!res.ok) {
    // Not a rejection — the homeserver did not answer. Refusing to start here
    // would turn a homeserver blip at deploy time into a relay that never comes
    // up; the caller retries instead.
    throw new Error(`The homeserver did not answer whoami: ${String(res.status)}`);
  }
  const body = (await res.json()) as { user_id?: unknown };
  if (typeof body.user_id !== "string") {
    throw new Error("The service credentials were rejected by the homeserver");
  }
  return body.user_id;
};

/**
 * The most bytes an unauthenticated request may make this service hold.
 *
 * /ticket's body is `{"boardId": "..."}` — a few hundred bytes at the outside —
 * and it is read BEFORE the bearer token is checked, so without a cap a single
 * anonymous request can stream gigabytes into memory. Refused mid-stream, not
 * after concatenation.
 */
export const MAX_BODY_BYTES = 4096;

/** Marks a body that blew the cap, so the route can answer 413 rather than 400. */
export const BODY_TOO_LARGE: unique symbol = Symbol("body too large");

export const readBody = async (request: Readable): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let total = 0;
  // `destroyOnReturn: false`, because the default is the trap: leaving a
  // `for await` early calls the iterator's return(), which destroys the stream
  // AND its socket — so the 413 the route owes the client became a connection
  // reset. A generator-based test fake missed exactly this, which is why the
  // tests now run against real Readables. The early return leaves the stream
  // paused instead: TCP backpressure stalls the sender until the route's
  // `connection: close` tears things down after the response is out.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      return BODY_TOO_LARGE;
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
};

export const start = async (config: ServerConfig): Promise<{ close: () => Promise<void> }> => {
  const fetchImpl = config.fetchImpl ?? fetch;
  // Credentials FIRST: everything after this point assumes an identity the
  // homeserver honours.
  await verifyServiceCredentials(config.homeserverUrl, config.serviceToken, fetchImpl);

  const pool = new Pool({ connectionString: config.databaseUrl });
  const store = createStore(pool);
  const rooms = createJamRooms({ store });
  const tickets = createTickets({ ttlMs: config.ticketTtlMs ?? 30_000 });
  const aclTtlMs = config.aclTtlMs ?? 60_000;
  const bridge = createAclBridge({
    homeserver: config.homeserverUrl,
    ttlMs: aclTtlMs,
    capabilities: config.capabilities ?? { managerPowerLevel: 50, editPowerLevel: 0 },
    serviceToken: config.serviceToken,
  });
  const authoriser = createAuthoriser({ bridge });
  const health: HealthState = { inaccessibleRooms: [] };
  // The one joiner, shared: mint and the sweep are the two places a missing
  // membership is DISCOVERED, and both recover the same way — by accepting the
  // invite the enable flow left pending.
  const joinRoom = createRoomJoiner({
    homeserverUrl: config.homeserverUrl,
    serviceToken: config.serviceToken,
    fetchImpl,
  });

  const lifecycle = createLifecycle({
    store,
    homeserver: {
      boardLifecycle: (boardId, roomId) =>
        readBoardLifecycle(config.homeserverUrl, config.serviceToken, boardId, roomId, fetchImpl),
      joinRoom,
    },
    ...(config.retentionMs === undefined ? {} : { retentionMs: config.retentionMs }),
  });

  let sweeping = false;
  const sweep = async (): Promise<void> => {
    // A sweep wedged on a hung homeserver must not stack another behind it
    // every interval; the next tick after it resolves runs normally.
    if (sweeping) return;
    sweeping = true;
    try {
      const observed = await lifecycle.sweepLifecycle();
      health.inaccessibleRooms = observed.inaccessibleRooms;
      await lifecycle.sweepRetention();
    } catch {
      // Enumeration itself failed (the database, most likely). The next
      // interval retries; an escape here would be an unhandled rejection,
      // which in Node takes the whole relay down over one sweep's bad luck.
    } finally {
      sweeping = false;
    }
  };
  // Once at startup, so a restart reports its unreadable rooms now rather than
  // one interval from now.
  void sweep();
  const sweepTimer = setInterval(() => void sweep(), config.sweepIntervalMs ?? SWEEP_INTERVAL_MS);

  const mint = createMintHandler({
    verifyToken: (token) => bridge.verifyUserToken(token),
    canAccessAsUser: (userId, boardId, roomId) => bridge.canAccessAsUser(userId, boardId, roomId),
    joinRoom,
    tickets,
  });

  const http = createServer((request, response) => {
    // The WHOLE handler guarded: any throw that escapes this async closure is an
    // unhandled rejection, and on modern Node an unhandled rejection kills the
    // process — one bad request must cost one 500, never the relay.
    void (async () => {
      const url = request.url ?? "/";
      if (url.startsWith("/health")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, inaccessibleRooms: health.inaccessibleRooms }));
        return;
      }
      if (url.startsWith("/ticket")) {
        const body = await readBody(request);
        if (body === BODY_TOO_LARGE) {
          // `connection: close` is what actually ends the flood: the response
          // reaches the client, and Node tears the socket down after it — the
          // unread remainder of the body dies with the connection instead of
          // being drained into memory.
          response.writeHead(413, { "content-type": "application/json", connection: "close" });
          response.end(JSON.stringify({ error: "Body too large" }));
          return;
        }
        const result = await mint({
          method: request.method ?? "GET",
          target: url,
          headers: { authorization: request.headers.authorization },
          body,
        });
        response.writeHead(result.status, { "content-type": "application/json" });
        response.end(JSON.stringify(result.body));
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
    })().catch((error: unknown) => {
      console.error("[jam-sync] request failed:", error);
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json" });
      }
      response.end(JSON.stringify({ error: "Internal error" }));
    });
  });

  const sockets = new WebSocketServer({
    server: http,
    // A FIXED protocol, never an echo of the offered credential: echoing writes
    // the ticket into every client connection object and any diagnostic that
    // logs the negotiated protocol — the exposure this design exists to remove.
    handleProtocols: () => SELECTED_PROTOCOL,
  });

  sockets.on("connection", (socket: WebSocket, request) => {
    const adapted: JamSocket = {
      send: (data) => {
        socket.send(data);
      },
      close: (code, reason) => {
        socket.close(code, reason);
      },
      onMessage: (handler) => {
        socket.on("message", (data: Buffer) => {
          handler(data.toString("utf8"));
        });
      },
      onClose: (handler) => {
        socket.on("close", handler);
      },
    };
    void handleConnection(
      adapted,
      {
        url: request.url ?? "/",
        protocols: (request.headers["sec-websocket-protocol"] ?? "")
          .split(",")
          .map((protocol) => protocol.trim()),
      },
      { rooms, authoriser, tickets, revalidateMs: aclTtlMs },
    );
  });

  await new Promise<void>((resolve) => {
    http.listen(config.port, resolve);
  });

  return {
    close: async () => {
      clearInterval(sweepTimer);
      sockets.close();
      await new Promise<void>((resolve, reject) => {
        http.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      await pool.end();
    },
  };
};
