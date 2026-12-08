import { AclError, readMembership } from "chat-acl-bridge";
import { RoomNotConnected } from "./acl.js";

/**
 * The `room` / `space` principal's resolver.
 *
 * Uses `acl-bridge`'s `readMembership` directly rather than `canAccessAsUser`,
 * for two reasons:
 *
 * 1. `canAccessAsUser` grades a BOARD — it also reads board lifecycle, which a
 *    workspace document does not have.
 * 2. It is TTL-cached, and spec §2.1 requires every release and every write to
 *    authorise FRESH. `readMembership` has no cache, so freshness here is a
 *    property of the call rather than a flag someone can forget to pass.
 *
 * A read that FAILS throws. `readMembership` returns `null` only for a 404, which
 * genuinely establishes that no membership exists; every other non-OK response is
 * the homeserver failing to answer and is raised, never reduced to "not a member".
 */

export interface MembershipDeps {
  readonly homeserver: string;
  readonly serviceToken: string;
  readonly fetchImpl?: typeof fetch;
}

export function createMembershipCheck(
  deps: MembershipDeps,
): (mxid: string, roomId: string) => Promise<boolean> {
  return async (mxid: string, roomId: string): Promise<boolean> => {
    const membership = await (
      deps.fetchImpl === undefined
        ? readMembership(deps.homeserver, deps.serviceToken, roomId, mxid)
        : readMembership(deps.homeserver, deps.serviceToken, roomId, mxid, deps.fetchImpl as never)
    ).catch((err: unknown) => {
      if (err instanceof AclError && err.status === 403) throw new RoomNotConnected(roomId);
      throw err;
    });
    // Only `join` is access. `invite` is "has not accepted", `leave` is "was a
    // member and is not now" — and a user who has left can still READ the room's
    // state as of their departure, which is exactly why readability was rejected
    // as a proof of membership (Codex round 1).
    return membership === "join";
  };
}
