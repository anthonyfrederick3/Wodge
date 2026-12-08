import type { IncomingMessage, ServerResponse } from "node:http";
import { bearer, cookieValue, createHandler, type ServerDeps } from "./server.js";

const asReq = (headers: Record<string, string | undefined>): IncomingMessage =>
  ({ headers }) as unknown as IncomingMessage;

describe("extractors", () => {
  it("reads a bearer token", () => {
    expect(bearer(asReq({ authorization: "Bearer abc" }))).toBe("abc");
    expect(bearer(asReq({}))).toBeUndefined();
  });

  it("reads a named cookie among others", () => {
    expect(cookieValue(asReq({ cookie: "a=1; forge_ticket=xyz; b=2" }), "forge_ticket")).toBe(
      "xyz",
    );
    expect(cookieValue(asReq({ cookie: "a=1" }), "forge_ticket")).toBeUndefined();
  });
});

describe("createHandler routing", () => {
  const deps = {
    port: 0,
    session: {} as unknown,
    proxy: { cookieName: "forge_ticket" } as unknown,
  } as ServerDeps;

  const invoke = (req: Partial<IncomingMessage>): Promise<{ status: number; body: string }> =>
    new Promise((resolve) => {
      const res = {
        headersSent: false,
        writeHead(status: number) {
          (res as { status?: number }).status = status;
          return res;
        },
        end(body?: string) {
          resolve({ status: (res as { status?: number }).status ?? 0, body: body ?? "" });
        },
      } as unknown as ServerResponse;
      createHandler(deps)(req as IncomingMessage, res);
    });

  it("answers /health", async () => {
    const r = await invoke({ method: "GET", url: "/health", headers: {} });
    expect(r.status).toBe(200);
    expect((JSON.parse(r.body) as { status: string }).status).toBe("ok");
  });

  it("405s a GET to the session mint path", async () => {
    const r = await invoke({ method: "GET", url: "/forge/_gateway/session", headers: {} });
    expect(r.status).toBe(405);
  });

  it("404s any other gateway-namespace path (never proxied upstream)", async () => {
    const r = await invoke({ method: "GET", url: "/forge/_gateway/whatever", headers: {} });
    expect(r.status).toBe(404);
  });

  it("401s a proxied request that presents no ticket (before reading a body)", async () => {
    const r = await invoke({ method: "GET", url: "/forge/issues", headers: {} });
    expect(r.status).toBe(401);
  });

  it("404s a path outside /forge (defense in depth — never proxied)", async () => {
    const r = await invoke({ method: "GET", url: "/etc/passwd", headers: {} });
    expect(r.status).toBe(404);
  });
});
