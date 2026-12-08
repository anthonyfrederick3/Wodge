import { createTickets, TicketError } from "./ticket.js";

/**
 * A ticket replaces sending a Matrix access token to the relay, so the
 * properties under test are the ones that make it a smaller thing to leak:
 * short-lived, one board, one use.
 */

const BOARD = "!room:agency.gov|abc";
const OTHER = "!room:agency.gov|def";
const ALICE = "@alice:agency.gov";

describe("tickets", () => {
  it("round-trips the user and board it was minted for", () => {
    const tickets = createTickets({ ttlMs: 30_000 });
    expect(tickets.redeem(tickets.issue({ userId: ALICE, boardId: BOARD }), BOARD)).toEqual({
      userId: ALICE,
      boardId: BOARD,
    });
  });

  it("refuses a ticket whose signature does not verify", () => {
    // Unsigned, a ticket is a claim rather than a credential: anyone could name
    // themselves the owner of any board.
    const tickets = createTickets({ ttlMs: 30_000 });
    const ticket = tickets.issue({ userId: ALICE, boardId: BOARD });
    const [body, signature] = ticket.split(".");
    const forged = Buffer.from(
      JSON.stringify({ u: "@eve:agency.gov", b: BOARD, e: Date.now() + 30_000, n: "x" }),
      "utf8",
    ).toString("base64url");
    expect(() => tickets.redeem(`${forged}.${String(signature)}`, BOARD)).toThrow(TicketError);
    // And a mangled signature over a genuine body.
    expect(() => tickets.redeem(`${String(body)}.not-the-signature`, BOARD)).toThrow(/signature/i);
  });

  it("refuses a malformed ticket without throwing something else", () => {
    const tickets = createTickets({ ttlMs: 30_000 });
    for (const bad of ["", ".", "no-separator", ".sig", "body."]) {
      expect(() => tickets.redeem(bad, BOARD)).toThrow(TicketError);
    }
  });

  it("refuses an expired ticket even when correctly signed", () => {
    let clock = 1_000_000;
    const tickets = createTickets({ ttlMs: 30_000, now: () => clock });
    const ticket = tickets.issue({ userId: ALICE, boardId: BOARD });
    clock += 30_001;
    expect(() => tickets.redeem(ticket, BOARD)).toThrow(/expired/i);
  });

  it("refuses a second use of the same ticket", () => {
    // A leaked ticket inside its window otherwise opens as many sockets as its
    // holder likes; spent, it opens none.
    const tickets = createTickets({ ttlMs: 30_000 });
    const ticket = tickets.issue({ userId: ALICE, boardId: BOARD });
    tickets.redeem(ticket, BOARD);
    expect(() => tickets.redeem(ticket, BOARD)).toThrow(/spent/i);
  });

  it("refuses a ticket minted for another board", () => {
    // Single-board, so a leak cannot be replayed across every board its holder
    // can see.
    const tickets = createTickets({ ttlMs: 30_000 });
    const ticket = tickets.issue({ userId: ALICE, boardId: BOARD });
    expect(() => tickets.redeem(ticket, OTHER)).toThrow(/another board/i);
  });

  it("does not burn a ticket presented for the wrong board", () => {
    // Otherwise anyone who observed a ticket could destroy it by redeeming it
    // somewhere it does not belong, without ever being able to use it.
    const tickets = createTickets({ ttlMs: 30_000 });
    const ticket = tickets.issue({ userId: ALICE, boardId: BOARD });
    expect(() => tickets.redeem(ticket, OTHER)).toThrow();
    expect(tickets.redeem(ticket, BOARD)).toMatchObject({ userId: ALICE });
  });

  it("does not un-spend a ticket when the relay restarts", () => {
    // Recreate rollouts are an explicit operating mode, so in-process
    // spent-tracking resets inside a ticket's own validity window — and a
    // captured ticket would become reusable exactly when the service bounces.
    // The signing key is generated per process, which invalidates every
    // outstanding ticket at once instead.
    const tickets = createTickets({ ttlMs: 30_000 });
    const ticket = tickets.issue({ userId: ALICE, boardId: BOARD });
    const afterRestart = createTickets({ ttlMs: 30_000 });
    expect(() => afterRestart.redeem(ticket, BOARD)).toThrow(TicketError);
  });

  it("does not accumulate spent tickets past their expiry", () => {
    // Bounded by the TTL, not by a count: an expired ticket is refused by the
    // expiry check anyway, so remembering it buys nothing — and a size cap would
    // start forgetting live ones under exactly the load where replay matters.
    let clock = 1_000_000;
    const tickets = createTickets({ ttlMs: 30_000, now: () => clock });
    for (let i = 0; i < 50; i += 1) {
      tickets.redeem(tickets.issue({ userId: ALICE, boardId: BOARD }), BOARD);
    }
    expect(tickets.spentCount()).toBe(50);
    clock += 30_001;
    const fresh = tickets.issue({ userId: ALICE, boardId: BOARD });
    tickets.redeem(fresh, BOARD);
    // The 50 are gone; only the live one is held. Growth is bounded by
    // redemptions within one TTL rather than by uptime.
    expect(tickets.spentCount()).toBe(1);
    expect(() => tickets.redeem(fresh, BOARD)).toThrow(/spent/i);
  });

  it("encodes into an alphabet a subprotocol header accepts", () => {
    // `Sec-WebSocket-Protocol` is a token list: no padding, no slashes, no plus
    // signs. Base64 would be rejected by conforming proxies before the handshake
    // completed, and the failure would look like a network fault.
    const tickets = createTickets({ ttlMs: 30_000 });
    for (let i = 0; i < 32; i += 1) {
      expect(tickets.issue({ userId: ALICE, boardId: BOARD })).toMatch(/^[A-Za-z0-9._~-]+$/);
    }
  });

  it("mints a distinct ticket every time", () => {
    // Two identical tickets would share a nonce, so spending one would spend the
    // other — a second tab, opened in the same millisecond, failing to connect.
    const tickets = createTickets({ ttlMs: 30_000, now: () => 1_000_000 });
    const minted = new Set(
      Array.from({ length: 64 }, () => tickets.issue({ userId: ALICE, boardId: BOARD })),
    );
    expect(minted.size).toBe(64);
  });
});

describe("what an unauthenticated caller can ask for", () => {
  it("does not sweep for a ticket that fails to verify", () => {
    // A full scan per redemption, run before the signature check, lets a client
    // amplify each malformed ticket into O(live redemptions) work.
    let clock = 1_000_000;
    const tickets = createTickets({ ttlMs: 30_000, now: () => clock });
    for (let i = 0; i < 10; i += 1) {
      tickets.redeem(tickets.issue({ userId: ALICE, boardId: BOARD }), BOARD);
    }
    clock += 30_001;
    expect(() => tickets.redeem("forged.signature", BOARD)).toThrow();
    // Every one of them is expired, and none was touched: the sweep did not run.
    expect(tickets.spentCount()).toBe(10);
  });

  it("keeps a live nonce when an older expired one is swept", () => {
    // The sweep stops at the first live entry, so it must not stop before
    // reaching the expired ones nor carry on past the live one.
    let clock = 1_000_000;
    const tickets = createTickets({ ttlMs: 30_000, now: () => clock });
    tickets.redeem(tickets.issue({ userId: ALICE, boardId: BOARD }), BOARD);
    clock += 20_000;
    const live = tickets.issue({ userId: ALICE, boardId: BOARD });
    tickets.redeem(live, BOARD);
    clock += 10_001;
    // Sweeps the first, reaches the second, stops.
    tickets.redeem(tickets.issue({ userId: ALICE, boardId: BOARD }), BOARD);
    expect(tickets.spentCount()).toBe(2);
    expect(() => tickets.redeem(live, BOARD)).toThrow(/spent/i);
  });
});
