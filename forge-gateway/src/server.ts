import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { bridgeScript } from "./bridge.js";
import { handleForge, handleSession, type ForgeProxyDeps, type SessionDeps } from "./handler.js";

export interface ServerDeps {
  readonly port: number;
  readonly session: SessionDeps;
  readonly proxy: ForgeProxyDeps;
  /** When present, the gateway serves HTTPS (dev TLS via a locally-trusted cert). */
  readonly tls?: { key: Buffer; cert: Buffer } | undefined;
}

/** The gateway's own namespace under /forge — never forwarded upstream. */
export const SESSION_PATH = "/forge/_gateway/session";
/** The child postMessage bridge, served (not proxied) with the app origin baked in. */
export const BRIDGE_PATH = "/forge/_gateway/bridge.js";
const GATEWAY_PREFIX = "/forge/_gateway/";
const MAX_BODY_BYTES = 25 * 1024 * 1024;

/** The bearer token from an Authorization header, if present. */
export const bearer = (req: IncomingMessage): string | undefined => {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return undefined;
  const match = /^Bearer (.+)$/i.exec(auth);
  return match?.[1];
};

/** The value of one cookie from the Cookie header, if present. */
export const cookieValue = (req: IncomingMessage, name: string): string | undefined => {
  const cookie = req.headers.cookie;
  if (typeof cookie !== "string") return undefined;
  for (const pair of cookie.split(/;\s*/)) {
    const eq = pair.indexOf("=");
    if (eq > 0 && pair.slice(0, eq) === name) return pair.slice(eq + 1);
  }
  return undefined;
};

class PayloadTooLarge extends Error {}

const readBody = async (req: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new PayloadTooLarge();
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
};

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/**
 * The transport shell: reads the request as values, routes, and writes the
 * response. All decisions live in handler.ts (tested without a socket); this does
 * IO and nothing else.
 */
export const createHandler = (deps: ServerDeps) => {
  return (req: IncomingMessage, res: ServerResponse): void => {
    void (async (): Promise<void> => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");

        // Baseline framing for EVERY response emitted on the forge origin
        // (health, session, 404/401/413/500) — the gateway serves the whole forge
        // origin, so nothing on it should be framable by anyone but the app. The
        // proxy path overrides this with Forgejo's MERGED CSP (handleForge ->
        // enforceFrameAncestors), which writeHead gives precedence.
        res.setHeader("content-security-policy", `frame-ancestors ${deps.proxy.appOrigin}`);

        if (req.method === "GET" && url.pathname === "/health") {
          sendJson(res, 200, { status: "ok", service: "forge-gateway" });
          return;
        }

        if (url.pathname === SESSION_PATH) {
          // CORS preflight for the cross-origin mint: unauthenticated by design,
          // echoes ONLY the pinned app origin, allows POST + Authorization.
          if (req.method === "OPTIONS") {
            res.writeHead(204, {
              "access-control-allow-origin": deps.session.appOrigin,
              "access-control-allow-credentials": "true",
              "access-control-allow-methods": "POST",
              "access-control-allow-headers": "Authorization",
              vary: "Origin",
            });
            res.end();
            return;
          }
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "method_not_allowed" });
            return;
          }
          const result = await handleSession(deps.session, { matrixToken: bearer(req) });
          const headers: Record<string, string> = {
            "content-type": "application/json",
            ...(result.headers ?? {}),
          };
          if (result.setCookie !== undefined) headers["set-cookie"] = result.setCookie;
          res.writeHead(result.status, headers);
          res.end(JSON.stringify(result.body));
          return;
        }

        // The bridge CHILD script, served (never proxied) with the pinned app
        // origin baked in — referenced from Forgejo's <head>. Public, no auth.
        if (req.method === "GET" && url.pathname === BRIDGE_PATH) {
          res.writeHead(200, {
            "content-type": "application/javascript; charset=utf-8",
            "cache-control": "no-cache",
          });
          res.end(bridgeScript(deps.proxy.appOrigin));
          return;
        }

        // The gateway's own namespace — never proxied (with OR without a trailing slash).
        if (url.pathname === "/forge/_gateway" || url.pathname.startsWith(GATEWAY_PREFIX)) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }

        // Defense in depth: only /forge[/**] is proxied. vite routes only those
        // here, but a direct hit to any other path must never reach Forgejo.
        if (url.pathname !== "/forge" && !url.pathname.startsWith("/forge/")) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }

        // Require a ticket BEFORE buffering the body, so an unauthenticated client
        // cannot make the gateway read a large body at all.
        const ticket = cookieValue(req, deps.proxy.cookieName) ?? bearer(req);
        if (ticket === undefined || ticket === "") {
          sendJson(res, 401, { error: "unauthorized", reason: "no forge ticket presented" });
          return;
        }

        let body: Buffer | undefined;
        if (req.method !== "GET" && req.method !== "HEAD") {
          try {
            body = await readBody(req);
          } catch (error) {
            if (error instanceof PayloadTooLarge) {
              sendJson(res, 413, { error: "payload_too_large" });
              return;
            }
            throw error;
          }
        }

        const response = await handleForge(deps.proxy, {
          method: req.method ?? "GET",
          path: req.url ?? "/",
          headers: req.headers,
          ticket,
          ...(body === undefined ? {} : { body }),
        });
        res.writeHead(response.status, response.headers);
        res.end(response.body);
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error("[forge-gateway] request failed:", error);
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
        else res.end();
      }
    })();
  };
};

export const start = (deps: ServerDeps): { close: () => Promise<void> } => {
  const handler = createHandler(deps);
  const server = deps.tls
    ? createHttpsServer({ key: deps.tls.key, cert: deps.tls.cert }, handler)
    : createServer(handler);
  server.listen(deps.port);
  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
};
