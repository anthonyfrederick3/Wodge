import { Readable } from "node:stream";
import { verifyServiceCredentials } from "./server.js";

/**
 * The startup credential check. The rest of server.ts is composition of parts
 * tested where they live, and is exercised end to end by Task 18's deployment
 * smoke — not unit-tested here, because a unit test of pure wiring asserts the
 * wiring twice.
 */

const answering = (status: number, body?: unknown): typeof fetch =>
  (() =>
    Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body ?? {}),
    })) as unknown as typeof fetch;

describe("verifyServiceCredentials", () => {
  it("resolves with the service's own identity", async () => {
    await expect(
      verifyServiceCredentials(
        "https://hs.example.org",
        "svc",
        answering(200, { user_id: "@jam-sync:example.org" }),
      ),
    ).resolves.toBe("@jam-sync:example.org");
  });

  it("refuses rejected credentials as a misconfiguration", async () => {
    // Serving on with an identity the homeserver refuses makes every lifecycle
    // sweep inconclusive forever — deletion would silently never happen.
    for (const status of [401, 403]) {
      await expect(
        verifyServiceCredentials("https://hs.example.org", "svc", answering(status)),
      ).rejects.toThrow(/credentials were rejected/i);
    }
  });

  it("distinguishes an unanswered homeserver from a rejection", async () => {
    // A blip at deploy time is a retry, not a misconfiguration — the caller's
    // supervisor restarts; an operator reading "credentials rejected" rotates a
    // perfectly good token.
    await expect(
      verifyServiceCredentials("https://hs.example.org", "svc", answering(502)),
    ).rejects.toThrow(/did not answer/i);
  });

  it("treats a 200 with no user id as a rejection", async () => {
    await expect(
      verifyServiceCredentials("https://hs.example.org", "svc", answering(200, {})),
    ).rejects.toThrow(/credentials were rejected/i);
  });
});

describe("readBody", () => {
  // REAL Readables, deliberately. A generator-based fake hid the defect this
  // block exists to pin: leaving a `for await` early calls the iterator's
  // return(), which on a real Node stream destroys it and its socket — so the
  // 413 became a connection reset while the fake showed nothing wrong.
  const streamOf = (chunks: Buffer[]): Readable => Readable.from(chunks);

  it("parses a small JSON body", async () => {
    const { readBody } = await import("./server.js");
    expect(await readBody(streamOf([Buffer.from('{"boardId":"x"}')]))).toEqual({ boardId: "x" });
  });

  it("stops reading an oversized body without destroying the stream", async () => {
    // /ticket reads the body BEFORE the bearer token is checked, so without a
    // cap one anonymous request can stream gigabytes into memory — and the
    // refusal must leave the socket alive, or the client gets ECONNRESET
    // instead of the 413 the route owes it.
    const { readBody, BODY_TOO_LARGE, MAX_BODY_BYTES } = await import("./server.js");
    const big = streamOf([Buffer.alloc(MAX_BODY_BYTES), Buffer.alloc(2), Buffer.alloc(1024)]);
    expect(await readBody(big)).toBe(BODY_TOO_LARGE);
    expect(big.destroyed).toBe(false);
  });

  it("reads undefined from a body that is not JSON", async () => {
    const { readBody } = await import("./server.js");
    expect(await readBody(streamOf([Buffer.from("not json")]))).toBeUndefined();
  });
});
