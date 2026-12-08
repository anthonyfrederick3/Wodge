import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The credential a client presents to open a board socket.
 *
 * A ticket exists because the obvious alternative is worse: sending the user's
 * Matrix access token to the relay would put an account credential — one that
 * can read every room the user is in — in the memory of a service whose job is
 * to merge drawings, for as long as a tab stays open. A ticket is scoped to one
 * board, valid for seconds, and useless once spent.
 *
 * Signed, because an unsigned ticket is a claim rather than a credential. The
 * relay is the only party that can produce one; the client's part is to fetch it
 * and hand it straight back.
 *
 * This module NEVER sees an access token. Establishing who the caller is happens
 * at the mint endpoint, which discards the token as soon as the homeserver has
 * named its owner — so the strongest form of "the token is not retained" is that
 * the thing retaining state was never given it.
 */

/** What a redeemed ticket establishes. Nothing else is carried. */
export interface TicketClaims {
  readonly userId: string;
  readonly boardId: string;
}

export class TicketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TicketError";
  }
}

/**
 * Base64url, and no padding.
 *
 * A ticket travels in `Sec-WebSocket-Protocol`, which is a list of HTTP tokens:
 * no `=`, no `+`, no `/`. Ordinary base64 uses all three, and a conforming proxy
 * would reject the handshake before it completed — surfacing to the user as a
 * network fault rather than as anything a log would explain.
 */
const encode = (bytes: Buffer): string => bytes.toString("base64url");

const SEPARATOR = ".";

interface Payload {
  readonly u: string;
  readonly b: string;
  /** Expiry, epoch ms. */
  readonly e: number;
  /** Nonce, which is also the single-use identity. */
  readonly n: string;
}

export interface TicketsConfig {
  /**
   * How long a ticket is valid. Short: it is redeemed within a round trip of
   * being minted, so this bounds a leaked one's usefulness, not a user's session.
   */
  readonly ttlMs: number;
  /** Injectable for tests; expiry is otherwise untestable without waiting. */
  readonly now?: () => number;
}

/**
 * A signer and redeemer, with a key generated HERE.
 *
 * The key is per-process and never configured, so a restart invalidates every
 * outstanding ticket at once. That is deliberate: spent-ticket tracking lives in
 * memory, and a rollout that restarted the relay would otherwise un-spend every
 * ticket still inside its validity window — a captured ticket becoming reusable
 * exactly when the service bounces. Cheap to do, because tickets live for
 * seconds and every connection attempt mints a fresh one anyway.
 *
 * The consequence to accept: a redeployment mid-handshake fails that handshake.
 * The client's reconnect mints again, which it must be able to do regardless.
 */
export const createTickets = (config: TicketsConfig) => {
  const now = config.now ?? Date.now;
  const key = randomBytes(32);

  /**
   * Nonces of tickets already redeemed, with the expiry that lets them be
   * forgotten.
   *
   * Bounded by the TTL rather than by a count: a ticket past its expiry is
   * refused by the expiry check regardless, so remembering it buys nothing, and
   * an LRU with a size cap would start forgetting live ones under load — which
   * is precisely when replay matters.
   */
  const spent = new Map<string, number>();

  /**
   * Drop expired nonces from the FRONT, stopping at the first live one.
   *
   * A full scan would be O(live redemptions) per call, and calling it before the
   * signature check let an unauthenticated client amplify each malformed ticket
   * into that much work — enough to occupy the event loop. So this is amortised
   * to the number actually deleted, and it runs only for a ticket that already
   * verified.
   *
   * Insertion order is redemption order while every expiry is issue time plus
   * one fixed TTL, so the order is sorted to within a single window. Stopping
   * early can therefore leave a few expired nonces behind for one more sweep,
   * which costs a little memory and nothing in correctness: the expiry check
   * refuses them regardless of whether they are still remembered.
   *
   * The tests pin what they can — that the sweep runs only after verification,
   * and that it never drops a live nonce. The BOUND itself is not test-visible:
   * a version that scanned the whole map and deleted the same entries would pass
   * every case here. Changing this loop is therefore a performance decision no
   * test will catch.
   */
  const forget = (at: number): void => {
    for (const [nonce, expiry] of spent) {
      if (expiry > at) break;
      spent.delete(nonce);
    }
  };

  const sign = (body: string): string => encode(createHmac("sha256", key).update(body).digest());

  return {
    /**
     * How many spent nonces are still remembered.
     *
     * An operational counter — the relay reports it — and the only way to observe
     * that the sweep bounds itself. Growth here is bounded by redemptions within
     * one TTL, not by uptime.
     */
    spentCount: (): number => spent.size,

    /**
     * Sign a ticket for a user and ONE board.
     *
     * Single-board so a leak cannot be replayed across every board its holder
     * can see: the relay checks the board it was minted for against the board
     * being opened, and a mismatch is a refusal rather than a downgrade.
     */
    issue: (claims: TicketClaims): string => {
      const payload: Payload = {
        u: claims.userId,
        b: claims.boardId,
        e: now() + config.ttlMs,
        n: encode(randomBytes(16)),
      };
      const body = encode(Buffer.from(JSON.stringify(payload), "utf8"));
      return `${body}${SEPARATOR}${sign(body)}`;
    },

    /**
     * Verify a ticket for the board being opened, and SPEND it.
     *
     * `boardId` is required rather than returned for comparison: the connection
     * always knows which board it is opening, and a signature that verified
     * would otherwise be enough to satisfy a caller who forgot to check.
     *
     * Order matters. Signature, then expiry, then board, then spend — so a
     * ticket presented for the wrong board is not burned. Burning it would let
     * anyone who observed a ticket destroy it by redeeming it somewhere it does
     * not belong.
     */
    redeem: (ticket: string, boardId: string): TicketClaims => {
      const at = now();
      const cut = ticket.indexOf(SEPARATOR);
      if (cut <= 0 || cut === ticket.length - 1) {
        throw new TicketError("Malformed ticket");
      }
      const body = ticket.slice(0, cut);
      const signature = ticket.slice(cut + 1);

      // Constant-time, and length-checked first: `timingSafeEqual` throws on a
      // length mismatch rather than returning false.
      const expected = Buffer.from(sign(body), "utf8");
      const offered = Buffer.from(signature, "utf8");
      if (expected.length !== offered.length || !timingSafeEqual(expected, offered)) {
        throw new TicketError("Ticket signature does not verify");
      }

      let payload: Payload;
      try {
        payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload;
      } catch {
        throw new TicketError("Malformed ticket");
      }
      // Signed by us and still unreadable means a bug in this module, not an
      // attack — but it must not be read as a ticket for `undefined`.
      if (
        typeof payload !== "object" ||
        payload === null ||
        typeof payload.u !== "string" ||
        typeof payload.b !== "string" ||
        typeof payload.n !== "string" ||
        typeof payload.e !== "number"
      ) {
        throw new TicketError("Malformed ticket");
      }

      if (payload.e <= at) throw new TicketError("Ticket has expired");
      if (payload.b !== boardId) throw new TicketError("Ticket is for another board");

      // Only now: a verified, unexpired, correctly-addressed ticket. Sweeping
      // before this point is work an unauthenticated caller can ask for.
      forget(at);
      if (spent.has(payload.n)) throw new TicketError("Ticket is already spent");

      spent.set(payload.n, payload.e);
      return { userId: payload.u, boardId: payload.b };
    },
  };
};

export type Tickets = ReturnType<typeof createTickets>;
