import { randomUUID } from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { isReadable } from "./grant.js";
import { assetCacheHeaders, filterRequestHeaders, filterResponseHeaders } from "./headers.js";
import { handleMint, type MintDeps } from "./mint.js";
import { handleProxyRequest, type ProxyDeps } from "./proxy.js";
import { classifyFrame } from "./ws-scope.js";

/**
 * The transport shell.
 *
 * Composition and IO, nothing else — every decision this service makes lives in
 * a module that can be tested without a socket. jam-sync is built the same way,
 * and it is why its connection logic is unit-testable at all.
 */

/**
 * The ticket rides `Authorization: Bearer` on HTTP.
 *
 * Never a query parameter: a URL leaks through history, referrers, and every
 * access log between here and the browser.
 */
const ticketFrom = (headers: http.IncomingHttpHeaders): string | undefined => {
  const value = headers.authorization;
  if (typeof value !== "string") return undefined;
  const [scheme, token] = value.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || token === undefined) return undefined;
  return token;
};

/**
 * Bodies are capped. The mint endpoint takes a board id and nothing else, so it
 * gets a small cap; a document mutation is legitimately large, so the RPC cap is
 * generous but still bounded — an unbounded proxy is a memory exhaustion primitive
 * for anyone who can reach it.
 */
const MINT_MAX_BYTES = 4 * 1024;
const RPC_MAX_BYTES = 32 * 1024 * 1024;

class BodyTooLarge extends Error {}

const readBody = async (request: http.IncomingMessage, limit: number): Promise<string> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > limit) throw new BodyTooLarge();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const send = (
  response: http.ServerResponse,
  status: number,
  headers: Record<string, string | string[] | number | undefined>,
  body: string,
): void => {
  response.writeHead(status, headers);
  response.end(body);
};

const json = (response: http.ServerResponse, status: number, body: unknown): void =>
  send(response, status, { "content-type": "application/json" }, JSON.stringify(body));

export interface ServerConfig {
  readonly port: number;
  readonly mint: MintDeps;
  readonly proxy: ProxyDeps;
  /** Upstream Penpot origin, e.g. http://penpot-backend:6060. Never public. */
  readonly upstreamOrigin: string;
  /**
   * Upstream Penpot WebSocket origin, e.g. ws://penpot-backend:6060. Never public.
   * The notification socket is proxied here with a server-side credential.
   */
  readonly upstreamWsOrigin: string;
  /**
   * How often a live socket is re-graded against Matrix. A revocation lands on
   * the next tick, which is the socket's half of the live-revocation gate — no
   * reconnect, no reload. Defaults to the ACL cache TTL so a revalidation inside
   * it costs no homeserver round trip.
   */
  readonly wsRevalidateMs?: number;
  /** Resolve an asset path to its owning file, or undefined if it has none. */
  readonly assetOwner: (assetPath: string) => Promise<string | undefined>;
  readonly fetchImpl?: typeof fetch;
  /**
   * How the gateway dials the upstream socket. Injectable so the wiring is
   * testable without a Penpot; defaults to a real `ws` client.
   */
  readonly wsConnect?: (url: string, headers: Record<string, string>) => WebSocket;
}

/** The RPC path prefixes Penpot serves, and the only ones proxied. */
const RPC_PREFIXES = ["/api/main/methods/", "/api/rpc/command/"];

/** The single collaboration socket the editor opens. */
const WS_PATH = "/ws/notifications";
/** The prefix a client mounts its ticket under in the subprotocol list. */
const WS_TICKET_PROTOCOL = "design.ticket.";
/** What the gateway SELECTS — fixed, never an echo of the ticket (jam-sync's rule). */
const WS_SELECTED_PROTOCOL = "design.v1";
const WS_REVALIDATE_MS = 60_000;
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const ticketFromProtocols = (header: string | undefined): string | undefined => {
  for (const protocol of (header ?? "").split(",")) {
    const trimmed = protocol.trim();
    if (trimmed.startsWith(WS_TICKET_PROTOCOL)) {
      const ticket = trimmed.slice(WS_TICKET_PROTOCOL.length);
      if (ticket.length > 0) return ticket;
    }
  }
  return undefined;
};

export const start = (config: ServerConfig) => {
  const fetchImpl = config.fetchImpl ?? fetch;

  const server = http.createServer((request, response) => {
    // One bad request costs one 500, never the gateway: an escaped rejection
    // would take the process down and every open board with it.
    void (async () => {
      const url = new URL(request.url ?? "/", "http://placeholder");
      const path = url.pathname;

      if (path === "/health") {
        json(response, 200, { ok: true });
        return;
      }

      if (path === "/design/ticket" && request.method === "POST") {
        let body: string;
        try {
          body = await readBody(request, MINT_MAX_BYTES);
        } catch {
          send(response, 413, { "content-type": "application/json", connection: "close" }, "{}");
          return;
        }
        let parsed: { boardId?: unknown };
        try {
          parsed = JSON.parse(body) as { boardId?: unknown };
        } catch {
          json(response, 400, { error: "bad-request" });
          return;
        }
        const result = await handleMint(config.mint, {
          boardId: typeof parsed.boardId === "string" ? parsed.boardId : undefined,
          matrixToken: ticketFrom(request.headers),
        });
        json(response, result.status, result.body);
        return;
      }

      const rpcPrefix = RPC_PREFIXES.find((prefix) => path.startsWith(prefix));
      if (rpcPrefix !== undefined) {
        let body: string;
        try {
          body = await readBody(request, RPC_MAX_BYTES);
        } catch {
          send(response, 413, { "content-type": "application/json", connection: "close" }, "{}");
          return;
        }
        const result = await handleProxyRequest(config.proxy, {
          method: request.method ?? "GET",
          rpcMethod: path.slice(rpcPrefix.length),
          query: url.searchParams,
          headers: request.headers,
          body,
          ticket: ticketFrom(request.headers),
        });
        send(response, result.status, result.headers, result.body);
        return;
      }

      if (path.startsWith("/assets/")) {
        await handleAsset(request, response, path, url);
        return;
      }

      // Default deny. Anything Penpot serves that is not named above — the
      // dashboard, login, management, debug, metrics — has no route here.
      json(response, 404, { error: "not-found" });
    })().catch(() => {
      if (!response.headersSent) json(response, 500, { error: "internal" });
      else response.end();
    });
  });

  /**
   * Assets are authorised by OWNERSHIP, not by knowing an id.
   *
   * Penpot's own file-media route serves by id with no authentication at all, so
   * an opaque id is emphatically not a capability here: the gateway resolves what
   * file an asset belongs to and checks it against the ticket before a byte moves.
   */
  const handleAsset = async (
    request: http.IncomingMessage,
    response: http.ServerResponse,
    path: string,
    url: URL,
  ): Promise<void> => {
    const ticket = ticketFrom(request.headers);
    if (ticket === undefined) {
      json(response, 401, { error: "unauthorized" });
      return;
    }
    let claims;
    try {
      claims = config.proxy.tickets.verify(ticket);
    } catch {
      json(response, 401, { error: "unauthorized" });
      return;
    }

    const owner = await config.assetOwner(path);
    if (owner === undefined || owner !== claims.root) {
      json(response, 403, { error: "forbidden", reason: "asset is outside this board" });
      return;
    }

    // Re-grade against Matrix, exactly like the RPC read path: an asset is a
    // read, so a cached grade is acceptable, but skipping the grade entirely
    // would let a revoked user keep pulling a board's media until the ticket
    // expired — revocation must land here too.
    let grant;
    try {
      grant = await config.proxy.grade(claims.userId, claims.boardId, { fresh: false });
    } catch {
      json(response, 503, {
        error: "unavailable",
        reason: "the authorisation service did not answer",
      });
      return;
    }
    if (grant === null || !isReadable(grant)) {
      json(response, 403, { error: "forbidden", reason: "no access to this board" });
      return;
    }

    const credential = await config.proxy.credentialFor(claims.userId);
    const upstream = await fetchImpl(`${config.upstreamOrigin}${path}${url.search}`, {
      headers: {
        ...(filterRequestHeaders(request.headers) as Record<string, string>),
        authorization: `Bearer ${credential}`,
      },
    });

    const headers = filterResponseHeaders(
      Object.fromEntries(upstream.headers.entries()) as http.IncomingHttpHeaders,
    );
    response.writeHead(upstream.status, { ...headers, ...assetCacheHeaders() });
    const buffer = Buffer.from(await upstream.arrayBuffer());
    response.end(buffer);
  };

  // --- The collaboration socket ---
  //
  // Proxied, not terminated: the editor speaks Penpot's notification protocol
  // end to end, and the gateway sits in the middle enforcing board scope on every
  // client frame and injecting the server-side credential the browser never holds.
  const wss = new WebSocketServer({
    noServer: true,
    // Fixed, never an echo of the offered ticket — echoing would write the ticket
    // into every connection object and any log of the negotiated protocol.
    handleProtocols: () => WS_SELECTED_PROTOCOL,
    // A ticket holder must not be able to make the gateway hold unbounded memory
    // with one large frame. Penpot's own frames are small (a subscribe, a pointer
    // move, a change batch); 1 MiB is generous for those and a hard ceiling.
    maxPayload: 1024 * 1024,
  });
  const wsConnect = config.wsConnect ?? ((url, headers) => new WebSocket(url, { headers }));

  const rejectUpgrade = (socket: Duplex, status: number, text: string): void => {
    try {
      socket.write(
        `HTTP/1.1 ${String(status)} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    } catch {
      /* the socket is already gone; nothing to report */
    }
    try {
      socket.destroy();
    } catch {
      /* idem */
    }
  };

  /**
   * Wire an accepted client socket to its own upstream socket.
   *
   * Client → upstream is classified per frame: only the ticket's own file may be
   * subscribed to or have presence announced on it (ws-scope.ts). Upstream →
   * client is a passthrough — it is already scoped, because the only subscription
   * the gateway let through was for the ticket's file. A revalidation timer closes
   * the pair the moment Matrix stops granting read, which is the socket's half of
   * the live-revocation gate.
   */
  const proxyConnection = (
    client: WebSocket,
    claims: { userId: string; boardId: string; root: string },
    credential: string,
    initialTicket: string,
    sessionId: string,
  ): void => {
    let ticket = initialTicket;
    const renewTicket = (candidate: string): void => {
      try {
        const renewed = config.proxy.tickets.verify(candidate);
        if (
          renewed.userId === claims.userId &&
          renewed.boardId === claims.boardId &&
          renewed.root === claims.root
        ) {
          ticket = candidate;
        }
      } catch {
        return;
      }
    };
    const upstream = wsConnect(
      `${config.upstreamWsOrigin}${WS_PATH}?session-id=${encodeURIComponent(sessionId)}`,
      { authorization: `Bearer ${credential}` },
    );

    let closed = false;
    let upstreamOpen = false;
    // Bounded: frames buffered before the upstream handshake completes cannot be
    // allowed to grow without limit while the upstream stalls.
    const PENDING_MAX = 64;
    const pending: string[] = [];
    let timer: ReturnType<typeof setInterval> | undefined;
    const closeBoth = (code?: number, reason?: string): void => {
      if (closed) return;
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      try {
        client.close(code, reason);
      } catch {
        /* idem */
      }
      try {
        upstream.close();
      } catch {
        /* idem */
      }
    };

    upstream.on("open", () => {
      upstreamOpen = true;
      for (const frame of pending) upstream.send(frame);
      pending.length = 0;
    });
    // Already scoped on the way in, so the return path is a straight relay.
    upstream.on("message", (data: unknown, isBinary: boolean) => {
      try {
        client.send(data as Buffer, { binary: isBinary });
      } catch {
        /* idem */
      }
    });
    upstream.on("close", () => closeBoth(1001, "upstream closed"));
    upstream.on("error", () => closeBoth(1011, "upstream error"));

    client.on("message", (data: unknown) => {
      const frame = (data as Buffer).toString("utf8");
      if (frame.startsWith(WS_TICKET_PROTOCOL)) {
        renewTicket(frame.slice(WS_TICKET_PROTOCOL.length));
        return;
      }
      const action = classifyFrame(frame, claims.root);
      // Both "drop" and "refuse" mean the same thing at the transport: the frame
      // is not relayed. The distinction is for a future that injects an error
      // frame back; the enforcement is simply not forwarding.
      if (action.kind !== "forward") return;
      if (upstreamOpen) {
        upstream.send(frame);
      } else if (pending.length < PENDING_MAX) {
        pending.push(frame);
      } else {
        // The upstream is not draining and the client keeps sending; rather than
        // hold more, tear the pair down.
        closeBoth(1013, "upstream not ready");
      }
    });
    client.on("close", () => closeBoth());
    client.on("error", () => closeBoth());

    timer = setInterval(() => {
      // The ticket's own expiry is a HARD deadline, re-checked every tick and
      // independent of the homeserver: `verify` throws once the ticket has
      // expired (or is somehow no longer valid), so even during an outage a
      // socket cannot outlive its ticket. This is the "expiry ceiling" the
      // ticket promises — enforced here, not just at the handshake.
      try {
        config.proxy.tickets.verify(ticket);
      } catch {
        closeBoth(4401, "ticket expired");
        return;
      }
      void (async () => {
        let grant;
        try {
          grant = await config.proxy.grade(claims.userId, claims.boardId, { fresh: true });
        } catch {
          // Transient: the homeserver did not answer. Do NOT close on an outage —
          // that would drop every live board on a blip. The ticket-expiry check
          // above still bounds the socket even if the bridge never recovers.
          return;
        }
        if (grant === null || !isReadable(grant)) closeBoth(4403, "access revoked");
      })();
    }, config.wsRevalidateMs ?? WS_REVALIDATE_MS);
  };

  server.on("upgrade", (request, socket, head) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://placeholder");
      if (url.pathname !== WS_PATH) {
        rejectUpgrade(socket, 404, "Not Found");
        return;
      }
      const ticket = ticketFromProtocols(request.headers["sec-websocket-protocol"]);
      if (ticket === undefined) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      const requestedSession = url.searchParams.get("session-id") ?? "";
      const sessionId = SESSION_ID.test(requestedSession) ? requestedSession : randomUUID();
      let claims;
      try {
        claims = config.proxy.tickets.verify(ticket);
      } catch {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      // Grade before the socket is accepted: a demotion between minting and
      // connecting must take effect, exactly as jam-sync grades at handshake.
      let grant;
      try {
        grant = await config.proxy.grade(claims.userId, claims.boardId, { fresh: true });
      } catch {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }
      if (grant === null || !isReadable(grant)) {
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      const credential = await config.proxy.credentialFor(claims.userId);
      wss.handleUpgrade(request, socket, head, (client) => {
        proxyConnection(
          client,
          { userId: claims.userId, boardId: claims.boardId, root: claims.root },
          credential,
          ticket,
          sessionId,
        );
      });
    })().catch(() => {
      try {
        socket.destroy();
      } catch {
        /* idem */
      }
    });
  });

  server.listen(config.port);
  return {
    close: async (): Promise<void> => {
      wss.close();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    },
  };
};
