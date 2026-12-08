import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTickets, TicketError, type TicketClaims } from "./ticket.js";

const KEY = Buffer.alloc(32, 7);
const claims: TicketClaims = {
  userId: "@alice:example.org",
  boardId: "!room:example.org|b1",
  root: "11111111-1111-1111-1111-111111111111",
  teamId: "22222222-2222-2222-2222-222222222222",
  // Canonical (sorted) order: `issue` normalises, so this round-trips exactly.
  capabilities: ["edit", "view"],
  grantFingerprint: "fp-1",
  mappingVersion: "mv-1",
};

const tickets = (over: { ttlMs?: number; now?: () => number } = {}) =>
  createTickets({ key: KEY, ttlMs: over.ttlMs ?? 60_000, ...(over.now ? { now: over.now } : {}) });

describe("issue / verify", () => {
  it("round-trips every claim the gateway authorises on", () => {
    const t = tickets();
    expect(t.verify(t.issue(claims).token)).toEqual(claims);
  });

  it("is URL- and subprotocol-safe", () => {
    // The ticket rides Sec-WebSocket-Protocol, an HTTP token list: no `=`, `+`, `/`.
    expect(tickets().issue(claims).token).toMatch(/^[A-Za-z0-9._~-]+$/);
  });

  it("refuses a ticket signed with another key", () => {
    const mine = tickets();
    const theirs = createTickets({ key: Buffer.alloc(32, 9), ttlMs: 60_000 });
    expect(() => mine.verify(theirs.issue(claims).token)).toThrow(TicketError);
  });

  it("refuses a tampered payload", () => {
    const t = tickets();
    const [body, signature] = t.issue(claims).token.split(".");
    const forged = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(body!, "base64url").toString()),
        r: "other-file",
      }),
      "utf8",
    ).toString("base64url");
    expect(() => t.verify(`${forged}.${signature}`)).toThrow(TicketError);
  });

  it("refuses an expired ticket", () => {
    let clock = 1_000;
    const t = tickets({ ttlMs: 100, now: () => clock });
    const ticket = t.issue(claims).token;
    clock += 101;
    expect(() => t.verify(ticket)).toThrow(/expired/i);
  });

  it("refuses malformed input without throwing anything but a TicketError", () => {
    const t = tickets();
    for (const bad of ["", ".", "nodot", "a.", ".b", "!!!.???"]) {
      expect(() => t.verify(bad)).toThrow(TicketError);
    }
  });

  /**
   * A token minted by the same key for a different purpose is still the wrong
   * credential. Without the header claims, any other HMAC token this service
   * ever signs could be presented as a design ticket.
   */
  /**
   * A token minted by the same key for a different purpose is still the wrong
   * credential — so this must be rejected on the CLAIM, with a signature that
   * genuinely verifies. An earlier version of this test altered the payload and
   * reused an old signature, so it passed at the signature check and would have
   * passed with the iss/aud/typ check deleted entirely.
   */
  it("refuses a correctly-signed token whose purpose claims are wrong", () => {
    const t = tickets();
    const [body] = t.issue(claims).token.split(".");
    const payload = JSON.parse(Buffer.from(body!, "base64url").toString()) as Record<
      string,
      unknown
    >;
    for (const wrong of [{ typ: "other" }, { aud: "other" }, { iss: "other" }]) {
      const alteredBody = Buffer.from(JSON.stringify({ ...payload, ...wrong }), "utf8").toString(
        "base64url",
      );
      // Sign the ALTERED body with the real key, so the signature verifies and
      // only the claim check can refuse it.
      const signature = createHmac("sha256", KEY)
        .update(alteredBody)
        .digest()
        .toString("base64url");
      expect(() => t.verify(`${alteredBody}.${signature}`)).toThrow(/not a design ticket/);
    }
  });

  it("refuses a key too short to be a real secret", () => {
    // A silent config or decoding failure that yields an empty key would
    // otherwise produce tickets anyone could forge.
    expect(() => createTickets({ key: Buffer.alloc(8), ttlMs: 60_000 })).toThrow(/key/i);
  });

  /**
   * Capabilities are sorted at issue so the encoding cannot change without the
   * authority changing — the same rule the grant fingerprint follows.
   */
  it("normalises capability order", () => {
    const t = tickets();
    const a = t.verify(t.issue({ ...claims, capabilities: ["edit", "view"] }).token);
    const b = t.verify(t.issue({ ...claims, capabilities: ["view", "edit"] }).token);
    expect(a.capabilities).toEqual(b.capabilities);
  });

  /**
   * Deliberately NOT single-use: this ticket is presented on every RPC and every
   * asset fetch. Pinned so nobody "fixes" it into jam's spend-once model, which
   * would break the editor on its second request.
   */
  it("verifies repeatedly — it is a replayable bearer, by design", () => {
    const t = tickets();
    const ticket = t.issue(claims).token;
    expect(t.verify(ticket).root).toEqual(claims.root);
    expect(t.verify(ticket).root).toEqual(claims.root);
    expect(t.verify(ticket).root).toEqual(claims.root);
  });
});
