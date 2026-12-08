import { describe, it, expect } from "vitest";
import { createSubjectLookup, SubjectUnavailable } from "./subjects.js";

const key = Buffer.alloc(32, 3);
const lookup = (fetchImpl: typeof fetch) =>
  createSubjectLookup({ baseUrl: "http://il.test", callerKey: key, fetchImpl });
const res = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("createSubjectLookup", () => {
  it("passes through a bound subject", async () => {
    expect(await lookup(res({ issuer: "i", subject: "s" }))("@a:hs")).toEqual({
      issuer: "i",
      subject: "s",
    });
  });

  it("passes through null for an unbound account", async () => {
    expect(await lookup(res(null))("@a:hs")).toBeNull();
  });

  it("THROWS on 503 — identity-link's 'could not ask' must not become 'no binding'", async () => {
    await expect(lookup(res({ error: "unavailable" }, 503))("@a:hs")).rejects.toBeInstanceOf(
      SubjectUnavailable,
    );
  });

  it("THROWS on 401 — our caller key was rejected", async () => {
    await expect(lookup(res({}, 401))("@a:hs")).rejects.toBeInstanceOf(SubjectUnavailable);
  });

  it("THROWS when the network fails", async () => {
    const boom = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(lookup(boom)("@a:hs")).rejects.toBeInstanceOf(SubjectUnavailable);
  });

  it("POSTs the mxid in a body and never in the URL", async () => {
    let seenUrl = "";
    let seenBody = "";
    const spy = (async (u: string, init: RequestInit) => {
      seenUrl = u;
      seenBody = String(init.body);
      return new Response("null", { status: 200 });
    }) as unknown as typeof fetch;
    await lookup(spy)("@alice:hs");
    expect(seenUrl).toBe("http://il.test/identity-link");
    expect(seenUrl).not.toContain("alice");
    expect(JSON.parse(seenBody)).toEqual({ mxid: "@alice:hs" });
  });
});
