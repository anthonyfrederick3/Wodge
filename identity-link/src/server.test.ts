import { describe, it, expect } from "vitest";
import { createHandler, type HandlerDeps, type AuditEvent } from "./server.js";

const call = async (
  deps: HandlerDeps,
  {
    method = "POST",
    url = "/identity-link",
    auth = "Bearer ok" as string | undefined,
    body = '{"mxid":"@a:hs"}',
  } = {},
) => {
  const handler = createHandler(deps);
  const chunks: string[] = [];
  let code = 0;
  const req = Object.assign(
    (async function* () {
      yield Buffer.from(body);
    })(),
    { method, url, headers: { authorization: auth } },
  );
  const res = {
    writeHead(c: number) {
      code = c;
    },
    end(s?: string) {
      if (s !== undefined) chunks.push(s);
    },
  };
  await handler(req as never, res as never);
  return { code, body: chunks.join("") };
};

const base: HandlerDeps = {
  lookup: async () => ({ issuer: "http://idp", subject: "uuid-1" }),
  authorised: () => true,
  limiter: () => true,
  audit: () => {},
};

describe("createHandler", () => {
  it("answers a valid lookup", async () => {
    const r = await call(base);
    expect(r.code).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ issuer: "http://idp", subject: "uuid-1" });
  });

  it("answers null as a 200 with a null body, not a 404", async () => {
    const r = await call({ ...base, lookup: async () => null });
    expect(r.code).toBe(200);
    expect(JSON.parse(r.body)).toBeNull();
  });

  it("rejects an unauthorised caller", async () => {
    const r = await call({ ...base, authorised: () => false });
    expect(r.code).toBe(401);
  });

  it("checks authorisation BEFORE reading the body", async () => {
    // An unauthenticated caller must not be able to make us buffer 4KB.
    const r = await call({ ...base, authorised: () => false }, { body: "x".repeat(9000) });
    expect(r.code).toBe(401);
  });

  // No enumeration surface (invariant 7.12).
  it("refuses GET", async () => {
    const r = await call(base, { method: "GET", url: "/identity-link?mxid=@a:hs" });
    expect(r.code).toBe(405);
  });

  it("refuses any other path", async () => {
    const r = await call(base, { url: "/users" });
    expect(r.code).toBe(404);
  });

  it("serves /health unauthenticated", async () => {
    const r = await call(base, { url: "/health", method: "GET", auth: undefined });
    expect(r.code).toBe(200);
  });

  it("rejects a malformed body", async () => {
    const r = await call(base, { body: "not json" });
    expect(r.code).toBe(400);
  });

  it("rejects a body with no mxid", async () => {
    const r = await call(base, { body: "{}" });
    expect(r.code).toBe(400);
  });

  it("rejects a non-mxid string", async () => {
    const r = await call(base, { body: '{"mxid":"alice"}' });
    expect(r.code).toBe(400);
  });

  it("rejects an oversized body", async () => {
    const r = await call(base, { body: "x".repeat(9000) });
    expect(r.code).toBe(413);
  });

  // A lookup failure is retryable and must NOT read as "no binding".
  it("surfaces a lookup failure as a retryable 503, never as null", async () => {
    const r = await call({
      ...base,
      lookup: async () => {
        throw new Error("Synapse could not be asked");
      },
    });
    expect(r.code).toBe(503);
    expect(JSON.parse(r.body)).not.toBeNull();
  });

  it("rate limits a caller that exceeds the budget", async () => {
    let calls = 0;
    const deps = { ...base, limiter: () => ++calls <= 2 };
    expect((await call(deps)).code).toBe(200);
    expect((await call(deps)).code).toBe(200);
    expect((await call(deps)).code).toBe(429);
  });

  it("audits the outcome without ever recording the subject", async () => {
    const events: AuditEvent[] = [];
    await call({ ...base, audit: (e) => events.push(e) });
    expect(events).toEqual([{ mxid: "@a:hs", outcome: "found" }]);
    expect(JSON.stringify(events)).not.toContain("uuid-1");
  });

  it("audits a miss as 'none' and a failure as 'unavailable'", async () => {
    const events: AuditEvent[] = [];
    await call({ ...base, lookup: async () => null, audit: (e) => events.push(e) });
    await call({
      ...base,
      lookup: async () => {
        throw new Error("down");
      },
      audit: (e) => events.push(e),
    });
    expect(events.map((e) => e.outcome)).toEqual(["none", "unavailable"]);
  });
});
