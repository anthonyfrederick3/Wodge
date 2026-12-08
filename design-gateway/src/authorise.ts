import { grantMatches, type GrantLike, type GrantSubject } from "./grant.js";
import { lookup, type PolicyEntry } from "./policy.js";
import type { TicketClaims } from "./ticket.js";

/**
 * The authorisation decision for one proxied call.
 *
 * Separated from the transport so the whole decision can be tested without a
 * socket, a Penpot, or a homeserver — the same split jam-sync uses, and the
 * reason its connection logic is unit-testable at all.
 */

export type Decision =
  | { readonly kind: "allow"; readonly entry: PolicyEntry }
  /** A definite no. The caller may not do this, and asking again will not help. */
  | { readonly kind: "deny"; readonly reason: string }
  /**
   * We could not find out. Distinct from a denial on purpose: a homeserver that
   * is down must not read as "you are not allowed", because that would log users
   * out of their boards every time Matrix hiccups, and — worse — the opposite
   * mistake would let an outage grant access.
   */
  | { readonly kind: "unavailable"; readonly reason: string };

export interface AuthoriseInput {
  readonly claims: TicketClaims;
  readonly method: string;
  /**
   * Every file id this call touches: the direct target, plus any resolved from
   * indirect resource ids (media sources, upload sessions, thumbnail keys). The
   * caller resolves them; this decides on them.
   */
  readonly touchedFileIds: readonly string[];
  /** The freshly derived grant, or null when the derivation itself failed. */
  readonly grant: GrantLike | null;
  readonly subject: GrantSubject;
  /** The board→file mapping version as it is NOW. */
  readonly mappingVersion: string;
}

export const authorise = (input: AuthoriseInput): Decision => {
  const { claims, method, touchedFileIds, grant, subject, mappingVersion } = input;

  // 1. Default deny. The method must be one we reviewed; an unknown method is
  //    refused before anything else looks at it.
  const entry = lookup(method);
  if (entry === undefined) {
    return { kind: "deny", reason: `method is not on the design editor allowlist: ${method}` };
  }

  // 2. Freshness. A grant we could not derive is an outage, not a denial.
  if (grant === null) {
    return { kind: "unavailable", reason: "the grant could not be derived" };
  }
  if (!grantMatches(subject, grant, claims.grantFingerprint)) {
    return { kind: "deny", reason: "the authority behind this ticket has changed" };
  }
  if (mappingVersion !== claims.mappingVersion) {
    return { kind: "deny", reason: "this board no longer maps to the file the ticket names" };
  }

  // 3. Capability. Read from the FRESH grant, not from the ticket: the ticket
  //    records what was granted at mint, and the whole point of re-grading is
  //    that it may no longer be true. (The fingerprint check above would already
  //    have caught a change, but a capability check that read the ticket would be
  //    correct only by that coincidence — and would silently become wrong if the
  //    fingerprint ever stopped covering capabilities.)
  const live = new Set(grant.capabilities);
  if (!live.has(entry.capability)) {
    return {
      kind: "deny",
      reason: `this ticket does not carry the ${entry.capability} capability`,
    };
  }

  // 4. Scope. Every file this call touches must be the ticket's root — including
  //    the ones named indirectly, which is where cross-file pulls hide.
  if (touchedFileIds.length === 0) {
    return { kind: "deny", reason: "no file could be resolved for this call" };
  }
  for (const fileId of touchedFileIds) {
    if (fileId !== claims.root) {
      return { kind: "deny", reason: "this call reaches a file outside the ticket's board" };
    }
  }

  return { kind: "allow", entry };
};
