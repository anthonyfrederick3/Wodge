import { createHmac } from "node:crypto";
import { createTickets, ForgeTicketError } from "./ticket.js";

const KEY = Buffer.alloc(32, 7);

describe("forge ticket", () => {
  it("round-trips a userId and returns an expiry ahead of now", () => {
    let t = 1000;
    const tickets = createTickets({ key: KEY, ttlMs: 60_000, now: () => t });
    const { token, expiresAt } = tickets.issue({ userId: "@alice:hs" });
    expect(expiresAt).toBe(61_000);
    expect(tickets.verify(token).userId).toBe("@alice:hs");
  });

  it("rejects a tampered payload (old signature over a new body)", () => {
    const tickets = createTickets({ key: KEY, ttlMs: 60_000 });
    const { token } = tickets.issue({ userId: "@alice:hs" });
    const sig = token.slice(token.indexOf(".") + 1);
    const forgedBody = Buffer.from(
      JSON.stringify({
        iss: "chat-forge-gateway",
        aud: "chat-forge",
        typ: "forge-ticket",
        u: "@mallory:hs",
        e: 9_999_999_999_999,
      }),
      "utf8",
    ).toString("base64url");
    expect(() => tickets.verify(`${forgedBody}.${sig}`)).toThrow(ForgeTicketError);
  });

  it("rejects an expired ticket", () => {
    let t = 1000;
    const tickets = createTickets({ key: KEY, ttlMs: 100, now: () => t });
    const { token } = tickets.issue({ userId: "@a:hs" });
    t = 2000;
    expect(() => tickets.verify(token)).toThrow(/expired/);
  });

  it("rejects a correctly-signed ticket minted for a different service/audience", () => {
    const tickets = createTickets({ key: KEY, ttlMs: 60_000 });
    // A payload with the wrong audience, signed with the REAL key — so it clears
    // the signature check and must be refused on the audience/type check instead.
    const body = Buffer.from(
      JSON.stringify({
        iss: "chat-forge-gateway",
        aud: "someone-else",
        typ: "forge-ticket",
        u: "@a:hs",
        e: 9_999_999_999_999,
      }),
      "utf8",
    ).toString("base64url");
    const sig = createHmac("sha256", KEY).update(body).digest().toString("base64url");
    expect(() => tickets.verify(`${body}.${sig}`)).toThrow(/not a forge ticket/);
  });

  it("refuses a signing key below 32 bytes", () => {
    expect(() => createTickets({ key: Buffer.alloc(16), ttlMs: 1000 })).toThrow(/at least 32/);
  });

  it("rejects a malformed token", () => {
    const tickets = createTickets({ key: KEY, ttlMs: 1000 });
    expect(() => tickets.verify("notaticket")).toThrow(ForgeTicketError);
  });
});
