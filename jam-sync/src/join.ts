/**
 * Accepting the room invite the enable flow sent.
 *
 * Chat's enable action invites `@jam-sync` to the board's room, best-effort —
 * but an invite is only half a membership, and nothing here ran a `/sync` loop
 * to notice it. Rather than add one (a long-poll, a sync token, backoff state),
 * the two places that DISCOVER the missing membership — mint's grade and the
 * lifecycle sweep — attempt the join at the moment the need is proven. Synapse
 * honours a pending invite whenever the invitee asks, so invites that landed
 * while the relay was down heal the same way, for free.
 *
 * TOTAL, by contract: `true` joined, `false` everything else. Both callers run
 * inside paths where an escaped rejection has already killed the relay once
 * (Node treats an unhandled rejection as fatal); a joiner that can throw would
 * reopen exactly that hole.
 */

export interface RoomJoinerConfig {
  readonly homeserverUrl: string;
  /** The relay's OWN Matrix credential. Never a user's. */
  readonly serviceToken: string;
  readonly fetchImpl?: typeof fetch;
}

export type RoomJoiner = (roomId: string) => Promise<boolean>;

export const createRoomJoiner = (config: RoomJoinerConfig): RoomJoiner => {
  const fetchImpl = config.fetchImpl ?? fetch;
  return async (roomId) => {
    try {
      const res = await fetchImpl(
        // Encoded: a room id's `!` and `:` are not path characters. The token
        // rides the header and ONLY the header — URLs are what proxies log.
        `${config.homeserverUrl}/_matrix/client/v3/join/${encodeURIComponent(roomId)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.serviceToken}`,
            "content-type": "application/json",
          },
          body: "{}",
        },
      );
      if (res.ok) {
        // Worth a line: membership changes are provisioning events an operator
        // reconstructs incidents from.
        console.info(`[jam-sync] joined ${roomId}`);
        return true;
      }
      // A refusal is the ordinary answer for "no invite pending" — the caller's
      // recovery (reprovision from Chat's board list) is the same either way.
      return false;
    } catch {
      return false;
    }
  };
};
