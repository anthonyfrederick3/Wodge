/**
 * The authorization core of the workspace tier.
 *
 * A document is a user-owned object; access is an ACL of `(principal, capability)`
 * rows held here, NOT in Matrix. Rows come in five principal kinds, and only the
 * room/space kind defers to Matrix membership — which is why rooms remain a
 * first-class audience without being the only one.
 *
 * Three rules survived four rounds of adversarial review and are load-bearing:
 *
 * 1. **Membership means `join`, never readability.** A user who has LEFT a room can
 *    still read its state as-of-leave, so "can read" proves neither current
 *    membership nor current access. `isJoined` must be a fresh `m.room.member`
 *    check (`acl-bridge.canAccessAsUser` with `{ fresh: true }`).
 * 2. **Failure is never denial.** An unreachable homeserver, identity-link or IdP
 *    has not said "no". It throws, and the caller retries. Answering "denied" from
 *    a component that never answered strips real access silently.
 * 3. **Groups are resolved only when they could change the answer.** If a
 *    non-group row already grants what is being asked for, an IdP outage is
 *    irrelevant and must not fail the request. Querying anyway would turn an
 *    optional dependency into a global availability dependency.
 */

export type Capability = "view" | "edit";

export type Principal =
  | { readonly kind: "user"; readonly mxid: string }
  | { readonly kind: "room"; readonly roomId: string }
  | { readonly kind: "space"; readonly roomId: string }
  | { readonly kind: "domain"; readonly server: string }
  | { readonly kind: "idp-group"; readonly groupId: string }
  /**
   * `token` is a HASH of the share token, never the token itself, and it is NOT
   * the docId — spec §2.3. `domain`, when present, belongs to THIS row and is
   * evaluated atomically with it: a link grant must never be satisfied by an
   * unrelated `domain` row, which would combine two grants into a capability
   * neither conferred.
   */
  | { readonly kind: "link"; readonly tokenHash: string; readonly domain?: string };

export interface AclRow {
  readonly principal: Principal;
  readonly capability: Capability;
}

export interface Document {
  readonly docId: string;
  readonly ownerMxid: string;
}

export interface Caller {
  /** Verified from the ticket. Never taken from a request body. */
  readonly mxid: string;
  /** Hash of a share token the caller presented, if any. */
  readonly linkTokenHash?: string | undefined;
}

export interface Resolvers {
  /** FRESH current membership. `true` only for `membership === "join"`. */
  isJoined(mxid: string, roomId: string): Promise<boolean>;
  /**
   * The caller's IdP group ids, or `null` when the account has no verified
   * external subject (spec invariant 7.10 — no subject, no group access).
   * THROWS when the IdP or identity-link could not be asked.
   */
  groupsOf(mxid: string): Promise<readonly string[] | null>;
}

export class AuthorizationUnavailable extends Error {
  constructor(cause: string) {
    super(`authorization could not be determined: ${cause}`);
    this.name = "AuthorizationUnavailable";
  }
}

export class RoomNotConnected extends AuthorizationUnavailable {
  constructor(roomId: string) {
    super(`the documents service is not in room ${roomId}`);
    this.name = "RoomNotConnected";
  }
}

const RANK: Record<Capability, number> = { view: 1, edit: 2 };

const satisfies = (granted: Capability | null, required: Capability): boolean =>
  granted !== null && RANK[granted] >= RANK[required];

const best = (a: Capability | null, b: Capability | null): Capability | null => {
  if (a === null) return b;
  if (b === null) return a;
  return RANK[a] >= RANK[b] ? a : b;
};

const domainOf = (mxid: string): string => mxid.slice(mxid.indexOf(":") + 1);

/**
 * What this caller may do with this document, or `null` for no access.
 *
 * `required` is what the caller is trying to do. It is not a filter on the
 * answer — it is what decides whether the IdP needs to be consulted at all.
 */
export async function authorize(
  doc: Document,
  rows: readonly AclRow[],
  caller: Caller,
  required: Capability,
  resolvers: Resolvers,
): Promise<Capability | null> {
  // The owner is the root of trust for their own document and needs no row.
  if (caller.mxid === doc.ownerMxid) return "edit";

  const callerDomain = domainOf(caller.mxid);
  let granted: Capability | null = null;
  let notConnected: RoomNotConnected | null = null;
  const settle = (capability: Capability | null): Capability | null => {
    if (notConnected !== null && !satisfies(capability, required)) throw notConnected;
    return capability;
  };

  // Pass 1 — everything that does not need the IdP.
  for (const row of rows) {
    const p = row.principal;
    switch (p.kind) {
      case "user":
        if (p.mxid === caller.mxid) granted = best(granted, row.capability);
        break;
      case "domain":
        if (p.server === callerDomain) granted = best(granted, row.capability);
        break;
      case "link":
        // Authenticated caller + matching token, and the row's OWN domain
        // restriction if it carries one.
        if (
          caller.linkTokenHash !== undefined &&
          caller.linkTokenHash === p.tokenHash &&
          (p.domain === undefined || p.domain === callerDomain)
        ) {
          granted = best(granted, row.capability);
        }
        break;
      case "room":
      case "space": {
        // Membership reads can fail; a failure is not a denial.
        let joined: boolean;
        try {
          joined = await resolvers.isJoined(caller.mxid, p.roomId);
        } catch (err) {
          if (err instanceof RoomNotConnected) {
            notConnected = err;
            break;
          }
          throw new AuthorizationUnavailable(`membership check failed: ${String(err)}`);
        }
        if (joined) granted = best(granted, row.capability);
        break;
      }
      case "idp-group":
        break; // pass 2
    }
  }

  // Already sufficient: the IdP cannot change the answer, so do not ask it.
  if (satisfies(granted, required)) return granted;

  // Pass 2 — only the group rows that could actually raise the answer.
  const relevant = rows.filter(
    (r) => r.principal.kind === "idp-group" && !satisfies(granted, r.capability),
  );
  if (relevant.length === 0) return settle(granted);

  let groups: readonly string[] | null;
  try {
    groups = await resolvers.groupsOf(caller.mxid);
  } catch (err) {
    throw new AuthorizationUnavailable(`group resolution failed: ${String(err)}`);
  }
  // No verified external subject: matches no group row (invariant 7.10).
  if (groups === null) return settle(granted);

  const held = new Set(groups);
  for (const row of relevant) {
    const p = row.principal;
    if (p.kind === "idp-group" && held.has(p.groupId)) granted = best(granted, row.capability);
  }
  return settle(granted);
}
