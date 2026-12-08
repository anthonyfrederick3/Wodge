import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createBearerTickets, type BearerHeader } from "./bearer.js";

/**
 * A design-shaped bearer ticket, exercised through the shared factory. The point
 * is the golden token and the verify order — the two properties three services
 * used to each re-implement.
 */

class TestError extends Error {}

interface Claims {
  readonly userId: string;
  readonly capabilities: readonly string[];
}
interface Payload extends BearerHeader {
  readonly u: string;
  readonly c: readonly string[];
  readonly e: number;
}

const KEY = Buffer.alloc(32, 7);
const HEADER: BearerHeader = {
  iss: "chat-design-gateway",
  aud: "chat-design-engine",
  typ: "design-ticket",
};

const make = (over: { key?: Buffer; ttlMs?: number; now?: () => number } = {}) =>
  createBearerTickets<Claims, Payload>({
    key: over.key ?? KEY,
    ttlMs: over.ttlMs ?? 60_000,
    header: HEADER,
    wrongPurposeMessage: "wrong purpose",
    error: (m) => new TestError(m),
    encode: (claims, expiresAt) => ({
      ...HEADER,
      u: claims.userId,
      c: [...claims.capabilities].sort(),
      e: expiresAt,
    }),
    isValidShape: (p) =>
      typeof p.u === "string" &&
      typeof p.e === "number" &&
      Array.isArray(p.c) &&
      p.c.every((x) => typeof x === "string"),
    decode: (p) => ({ userId: p.u, capabilities: p.c }),
    ...(over.now ? { now: over.now } : {}),
  });

describe("bearer golden vector", () => {
  it("mints a fixed token for a fixed key, claims, and clock", () => {
    const tickets = make({ now: () => 1_000_000 });
    const { token, expiresAt } = tickets.issue({
      userId: "@alice:example.org",
      capabilities: ["view", "edit"],
    });
    expect(token).toBe(
      "eyJpc3MiOiJjaGF0LWRlc2lnbi1nYXRld2F5IiwiYXVkIjoiY2hhdC1kZXNpZ24tZW5naW5lIiwidHlwIjoiZGVzaWduLXRpY2tldCIsInUiOiJAYWxpY2U6ZXhhbXBsZS5vcmciLCJjIjpbImVkaXQiLCJ2aWV3Il0sImUiOjEwNjAwMDB9.2WiIVeJ4SWgZtmTnSSa-GA1puQEr0ggbxNpCCREDYKY",
    );
    expect(expiresAt).toBe(1_060_000);
  });
});

describe("issue / verify", () => {
  it("round-trips claims and normalises capability order at issue", () => {
    const tickets = make();
    const claims: Claims = { userId: "@alice:hs", capabilities: ["view", "edit"] };
    expect(tickets.verify(tickets.issue(claims).token)).toEqual({
      userId: "@alice:hs",
      capabilities: ["edit", "view"],
    });
  });

  it("is replayable — verifies the same token repeatedly", () => {
    const tickets = make();
    const { token } = tickets.issue({ userId: "@a:hs", capabilities: [] });
    expect(tickets.verify(token).userId).toBe("@a:hs");
    expect(tickets.verify(token).userId).toBe("@a:hs");
  });

  it("refuses a ticket signed with another key", () => {
    const mine = make();
    const theirs = make({ key: Buffer.alloc(32, 9) });
    expect(() => mine.verify(theirs.issue({ userId: "@a:hs", capabilities: [] }).token)).toThrow(
      TestError,
    );
  });

  it("refuses a correctly-signed token whose purpose claims are wrong", () => {
    const tickets = make();
    for (const wrong of [{ typ: "other" }, { aud: "other" }, { iss: "other" }]) {
      const body = Buffer.from(
        JSON.stringify({ ...HEADER, ...wrong, u: "@a:hs", c: [], e: 9_999_999_999_999 }),
        "utf8",
      ).toString("base64url");
      const sig = createHmac("sha256", KEY).update(body).digest().toString("base64url");
      expect(() => tickets.verify(`${body}.${sig}`)).toThrow(/wrong purpose/);
    }
  });

  it("refuses an expired ticket", () => {
    let clock = 1_000;
    const tickets = make({ ttlMs: 100, now: () => clock });
    const { token } = tickets.issue({ userId: "@a:hs", capabilities: [] });
    clock += 101;
    expect(() => tickets.verify(token)).toThrow(/expired/i);
  });

  it("refuses malformed input as the caller's error type", () => {
    const tickets = make();
    for (const bad of ["", ".", "nodot", "a.", ".b"]) {
      expect(() => tickets.verify(bad)).toThrow(TestError);
    }
  });

  it("refuses a key too short to be a real secret", () => {
    expect(() => make({ key: Buffer.alloc(8) })).toThrow(/at least 32/);
  });
});
