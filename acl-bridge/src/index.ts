import { createTtlCache } from "./cache.js";
import {
  canManage as canManageAt,
  capabilitiesFor,
  type Capability,
  type CapabilityConfig,
} from "./capability.js";
import { AclError } from "./errors.js";
import type { BoardLifecycle } from "./room-access.js";
import {
  readBoardLifecycle as defaultReadBoardLifecycle,
  readBoardRoom as defaultReadBoardRoom,
  readMembership as defaultReadMembership,
  readPowerLevel as defaultReadPowerLevel,
} from "./room-access.js";
import { verifyToken as defaultVerifyToken } from "./verify-token.js";

export { AclError, isUnavailable } from "./errors.js";
export type { AclErrorCode } from "./errors.js";
export type { Capability, CapabilityConfig } from "./capability.js";
export type { BoardLifecycle } from "./room-access.js";
// The relay's lifecycle sweep reads board state with the SERVICE token; exported
// from the root so consumers do not reach into dist/ paths that will move.
export { readBoardLifecycle, readMembership } from "./room-access.js";

export interface AccessGrant {
  readonly allowed: boolean;
  readonly capabilities: Set<Capability>;
  readonly canManage: boolean;
  readonly reason?: string;
}

/**
 * What a user may do with a board, as graded by the SERVICE rather than by them.
 *
 * Carries the lifecycle because the grade and the policy belong to different
 * layers: this reports that a board is `archived`, and the caller decides
 * whether that is openable. `null` means the room holds no such board — the
 * one case where there is nothing to have a policy about.
 */
export interface UserAccessGrant extends AccessGrant {
  readonly lifecycle: BoardLifecycle | null;
}

/**
 * Overridable reads, each OPTIONAL and merged over the defaults.
 *
 * Optional rather than a complete object a caller must supply whole: a consumer
 * that overrode the three reads this bridge started with would otherwise stop
 * compiling every time a new one is added, including — as happened here — for a
 * method it never calls. A test that fakes one read should not have to fake the
 * rest either.
 */
export interface AclBridgeDeps {
  verifyToken?: (hs: string, token: string) => Promise<string>;
  readBoardRoom?: (
    hs: string,
    token: string,
    resourceId: string,
    roomId: string,
  ) => Promise<boolean>;
  readPowerLevel?: (hs: string, token: string, roomId: string, userId: string) => Promise<number>;
  readMembership?: (
    hs: string,
    serviceToken: string,
    roomId: string,
    userId: string,
  ) => Promise<string | null>;
  readBoardLifecycle?: (
    hs: string,
    serviceToken: string,
    resourceId: string,
    roomId: string,
  ) => Promise<BoardLifecycle | null>;
}

export interface AclBridgeConfig {
  readonly homeserver: string;
  readonly ttlMs: number;
  readonly capabilities: CapabilityConfig;
  /**
   * The service's OWN access token, for grading a user who is not present to
   * offer one.
   *
   * Optional because only {@link createAclBridge.canAccessAsUser} needs it, and
   * a deployment that never grades on a user's behalf should not have to hold a
   * credential it does not use. Absent, that method throws rather than falling
   * back to the user's token — there is no user token to fall back to, which is
   * the entire reason this exists.
   */
  readonly serviceToken?: string;
  readonly deps?: AclBridgeDeps;
}

/**
 * Per-call options, shared by both grading entry points.
 *
 * `fresh` exists because invalidating and then asking is NOT the same thing.
 * Between those two calls a concurrent reader can start a load that the caller
 * then joins — fresh as of *its* start, but that start is not one the caller
 * chose and may predate the revocation being checked for. A caller about to
 * authorise a mutation cannot rely on that, so it asks for its own load.
 */
export interface AccessOptions {
  /** Drop the cached grade AND any load in flight for it, then derive again. */
  readonly fresh?: boolean;
}

const denied = (reason: string): AccessGrant => ({
  allowed: false,
  capabilities: new Set<Capability>(),
  canManage: false,
  reason,
});

/**
 * Every caller gets its own capability `Set`.
 *
 * The cache holds one grant object and hands it to every subsequent caller, so
 * without this a single consumer doing `capabilities.delete(...)` would revoke
 * that right for everyone until the entry expires.
 */
const copyGrant = (grant: AccessGrant): AccessGrant => ({
  allowed: grant.allowed,
  capabilities: new Set(grant.capabilities),
  canManage: grant.canManage,
  ...(grant.reason === undefined ? {} : { reason: grant.reason }),
});

/**
 * Resolves what a token's owner may do with a board, cached briefly.
 *
 * **A denial and an outage are different answers.** Only a homeserver that
 * actually said no produces `allowed: false`; a 429 or 5xx throws an
 * `AclError` with code `"unavailable"` and is never cached. Collapsing the two
 * would render as a permission error the user reads as being locked out, and
 * would persist for the whole TTL after a momentary blip.
 */
export const createAclBridge = (config: AclBridgeConfig) => {
  // MERGED, not chosen. `config.deps ?? defaults` meant supplying one fake read
  // silently replaced the real ones with `undefined`.
  const deps: Required<AclBridgeDeps> = {
    verifyToken: defaultVerifyToken,
    readBoardRoom: defaultReadBoardRoom,
    readPowerLevel: defaultReadPowerLevel,
    readMembership: defaultReadMembership,
    readBoardLifecycle: defaultReadBoardLifecycle,
    ...Object.fromEntries(
      Object.entries(config.deps ?? {}).filter(([, value]) => value !== undefined),
    ),
  };
  const cache = createTtlCache<AccessGrant>(config.ttlMs);
  // Its own cache, not a shared one keyed differently. The grants have different
  // shapes, and one copy function that dropped `lifecycle` on the way out would
  // silently hand every cached hit a board with no lifecycle.
  const userCache = createTtlCache<UserAccessGrant>(config.ttlMs);

  // The room is part of the question, not context. Keying on `token:resourceId`
  // alone would let a grant obtained for one room answer for another — handing
  // a non-member the rights they held somewhere else.
  const keyFor = (token: string, resourceId: string, roomId: string): string =>
    JSON.stringify([token, resourceId, roomId]);

  // Its own cache, so this cannot collide with a token key — but tagged anyway,
  // because a user id and an access token are both opaque strings and nothing
  // structural stops one from arriving where the other is expected.
  const userKeyFor = (userId: string, resourceId: string, roomId: string): string =>
    JSON.stringify(["as-user", userId, resourceId, roomId]);

  return {
    /** `resourceId` is opaque — a board id today, any future resource tomorrow. */
    canAccess: async (
      token: string,
      resourceId: string,
      roomId: string,
      opts?: AccessOptions,
    ): Promise<AccessGrant> => {
      const key = keyFor(token, resourceId, roomId);
      // Invalidate and load with nothing awaited between them, so no concurrent
      // reader can install a load in the gap for this call to join.
      if (opts?.fresh === true) cache.invalidate(key);
      const grant = await cache.get(key, async () => {
        let userId: string;
        try {
          userId = await deps.verifyToken(config.homeserver, token);
        } catch (error) {
          // ONLY a homeserver that actually rejected the credentials denies.
          // Everything else — an unreachable server, a whoami response missing
          // `user_id`, a programming error in this process — is rethrown. Any
          // of them converted to a denial would be cached for the full TTL, and
          // the user would read "invalid token" for a fault that was never
          // theirs.
          if (error instanceof AclError && error.code === "invalid-token") {
            return denied("Invalid access token");
          }
          throw error;
        }

        // Identity first, deliberately. Probing room state with an unverified
        // token would reveal which rooms exist to anyone holding a string.
        if (!(await deps.readBoardRoom(config.homeserver, token, resourceId, roomId))) {
          return denied("Not a member of the owning room");
        }

        // Not caught: a failed power-level read must not silently downgrade an
        // editor to a viewer.
        const powerLevel = await deps.readPowerLevel(config.homeserver, token, roomId, userId);
        return {
          allowed: true,
          capabilities: capabilitiesFor(powerLevel, config.capabilities),
          canManage: canManageAt(powerLevel, config.capabilities),
        };
      });
      return copyGrant(grant);
    },

    /**
     * What `userId` may do with a board, graded WITHOUT their credential.
     *
     * This is what lets a sync ticket be short-lived. A socket is revalidated
     * for as long as it stays open, which outlives any credential safe to keep
     * in memory, so the thing doing the re-grading cannot be the user's token.
     * It can be the service's, because the service is a member of every
     * board-enabled room and membership and power levels are room state any
     * member may read.
     *
     * Membership is checked FIRST, and a non-member gets no lifecycle. Grading
     * the board before the user would tell a caller whether a board exists in a
     * room its subject cannot see.
     *
     * A caller authorising a mutation passes `{ fresh: true }`: a grade cached
     * before a revocation is exactly the thing that must not authorise a write.
     */
    canAccessAsUser: async (
      userId: string,
      resourceId: string,
      roomId: string,
      opts?: AccessOptions,
    ): Promise<UserAccessGrant> => {
      const serviceToken = config.serviceToken;
      if (serviceToken === undefined) {
        throw new AclError(
          "unavailable",
          "Cannot grade a user without a service token: none was configured",
        );
      }
      const key = userKeyFor(userId, resourceId, roomId);
      if (opts?.fresh === true) userCache.invalidate(key);
      const grant = await userCache.get(key, async (): Promise<UserAccessGrant> => {
        // Not caught. A membership read that failed is the SERVICE unable to
        // look, and answering "not a member" from it would shut a board for
        // every member of a room the service was merely removed from.
        const membership = await deps.readMembership(
          config.homeserver,
          serviceToken,
          roomId,
          userId,
        );
        if (membership !== "join") {
          return {
            ...denied(
              membership === null
                ? "Not a member of the owning room"
                : `Not a member of the owning room (${membership})`,
            ),
            lifecycle: null,
          };
        }

        const lifecycle = await deps.readBoardLifecycle(
          config.homeserver,
          serviceToken,
          resourceId,
          roomId,
        );
        if (lifecycle === null) {
          return { ...denied("No such board in the owning room"), lifecycle: null };
        }

        const powerLevel = await deps.readPowerLevel(
          config.homeserver,
          serviceToken,
          roomId,
          userId,
        );
        return {
          allowed: true,
          capabilities: capabilitiesFor(powerLevel, config.capabilities),
          canManage: canManageAt(powerLevel, config.capabilities),
          lifecycle,
        };
      });
      return { ...copyGrant(grant), lifecycle: grant.lifecycle };
    },

    /**
     * The token's owner, and nothing else.
     *
     * For the mint endpoint, which authenticates with a user's token once and
     * discards it: identity is all it asks for, and grading happens separately
     * through `canAccessAsUser`. Exposed on the bridge rather than as a loose
     * function so it uses the SAME homeserver and injected deps as every other
     * check — a mint that verified against a different server than it grades
     * against would accept identities the grader has never heard of.
     */
    verifyUserToken: (token: string): Promise<string> => deps.verifyToken(config.homeserver, token),

    invalidate: (token: string, resourceId: string, roomId: string): void => {
      cache.invalidate(keyFor(token, resourceId, roomId));
    },

    /**
     * Drop a user's cached grade.
     *
     * Separate from {@link invalidate} because the two key spaces are separate:
     * a power-level change has to clear the grade of a user whose token this
     * service has never seen.
     */
    invalidateUser: (userId: string, resourceId: string, roomId: string): void => {
      userCache.invalidate(userKeyFor(userId, resourceId, roomId));
    },
  };
};

export type AclBridge = ReturnType<typeof createAclBridge>;
export { AclError as AclBridgeError };
