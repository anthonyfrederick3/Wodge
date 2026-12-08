/**
 * The browser's half of the design ticket.
 *
 * The editor talks to Penpot through the gateway, and every one of those calls
 * carries a ticket — never a Penpot session. This module caches and renews the
 * ticket for one board; the MINT itself belongs to the data layer, which holds
 * the Matrix credential the gateway authenticates (`layer.designTicket`), exactly
 * as jam's `boardSyncTicket` does. That keeps the credential where it lives and
 * this module a pure cache.
 *
 * Three properties matter more than the code that implements them:
 *
 * - **Per instance, not ambient.** The source lives in a closure belonging to one
 *   mounted editor. Two boards open in two tabs hold two different tickets and
 *   cannot act on each other's file. A cookie could not give that: it is shared
 *   by every tab on the origin, which is exactly why Penpot's own session is the
 *   wrong credential to hand a browser.
 * - **Never in a URL.** Tickets travel in the `Authorization` header and, for the
 *   socket, in `Sec-WebSocket-Protocol`. A URL leaks through history, referrers
 *   and every access log in the path.
 * - **Renewed, not extended.** A ticket expires; the source mints another. The
 *   gateway re-grades on renewal, so a user who lost access stops getting
 *   tickets — the expiry is a ceiling on staleness, not the revocation mechanism.
 */

/** The mount target the editor needs, resolved server-side and returned by mint. */
export interface MountTarget {
  readonly fileId: string;
  readonly pageId: string;
  readonly teamId: string;
}

/** What one mint returns: the ticket, its expiry, and the mount target. */
export interface TicketMint {
  readonly ticket: string;
  readonly expiresAt: number;
  readonly target: MountTarget;
}

/**
 * How long before expiry a ticket is replaced.
 *
 * A request that starts just before the ticket dies must not arrive just after.
 * Renewing early costs one extra mint; renewing late costs the user an error in
 * the middle of drawing.
 */
const RENEW_BEFORE_MS = 30_000;

export interface TicketSourceOptions {
  readonly now?: () => number;
}

/**
 * Cache a board's ticket, minting through `mint` when there is none or the held
 * one is near expiry. `mint` is `() => layer.designTicket(boardId)` in
 * production; the source never fetches, so a burst of requests costs one mint and
 * the credential logic stays in the data layer.
 */
export const createTicketSource = (
  mint: () => Promise<TicketMint>,
  options: TicketSourceOptions = {},
) => {
  const now = options.now ?? Date.now;

  let current: TicketMint | undefined;
  /** In-flight mint, so a burst of calls costs one round trip rather than N. */
  let pending: Promise<TicketMint> | undefined;

  const ensure = async (): Promise<TicketMint> => {
    const held = current;
    if (held !== undefined && held.expiresAt - RENEW_BEFORE_MS > now()) {
      return held;
    }
    if (pending !== undefined) return pending;
    pending = mint()
      .then((minted) => {
        current = minted;
        return minted;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };

  return {
    /** A usable ticket, minting or renewing as needed. */
    get: async (): Promise<string> => (await ensure()).ticket,

    /** The mount target for this board — file, page, team. Shares the mint. */
    getTarget: async (): Promise<MountTarget> => (await ensure()).target,

    /**
     * Drop the held ticket.
     *
     * Called when the gateway refuses one, so the next call mints rather than
     * replaying a ticket the gateway has already rejected.
     */
    invalidate: (): void => {
      current = undefined;
    },
  };
};

export type TicketSource = ReturnType<typeof createTicketSource>;
