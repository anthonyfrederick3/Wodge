/**
 * Canonical encoding of a Matrix-derived grant, and the freshness comparison
 * built on it.
 *
 * This exists because the obvious implementation is silently broken. The ACL
 * bridge returns `capabilities` as a JavaScript `Set`, and
 *
 *     JSON.stringify(new Set(["view", "edit"])) === "{}"
 *     JSON.stringify(new Set(["view"]))         === "{}"
 *
 * so a fingerprint that serialised the grant object would be **identical for an
 * editor and a viewer** — blind to precisely the downgrade the live-revocation
 * gate exists to catch. Every rule below is load-bearing:
 *
 * - an ARRAY, not an object, so no key ordering is involved;
 * - capabilities SORTED, because the bridge hands out a mutable copy and a
 *   consumer that deletes and re-adds one would otherwise change the encoding
 *   without changing the authority;
 * - `reason` EXCLUDED — it is prose, and prose is never authoritative here;
 * - `userId` / `roomId` / `resourceId` bound EXPLICITLY, because the grant does
 *   not carry them: two different users at the same power level in the same room
 *   produce byte-identical grants, and a fingerprint that could not tell them
 *   apart would let one user's freshness check pass on another's authority;
 * - a leading version tag, so a future change to this encoding invalidates old
 *   fingerprints instead of silently comparing across schemas.
 */

/** The subset of the bridge's grant this module reads. */
export interface GrantLike {
  readonly allowed: boolean;
  readonly capabilities: ReadonlySet<string> | readonly string[];
  readonly canManage: boolean;
  readonly lifecycle: string | null;
}

export interface GrantSubject {
  readonly userId: string;
  readonly roomId: string;
  readonly resourceId: string;
}

const ENCODING_VERSION = "v1";

export const grantFingerprint = (subject: GrantSubject, grant: GrantLike): string =>
  JSON.stringify([
    ENCODING_VERSION,
    subject.userId,
    subject.roomId,
    subject.resourceId,
    grant.allowed,
    [...grant.capabilities].sort(),
    grant.canManage,
    grant.lifecycle,
  ]);

/**
 * Whether a grant still matches the one a ticket was minted against.
 *
 * String equality on the canonical encoding — deliberately not a deep compare of
 * the grant objects, which would reintroduce every ordering and Set problem the
 * encoding removes.
 */
export const grantMatches = (
  subject: GrantSubject,
  grant: GrantLike,
  fingerprint: string,
): boolean => grantFingerprint(subject, grant) === fingerprint;

/**
 * Whether a grant permits writing.
 *
 * `allowed` alone is NOT enough: the bridge reports `allowed: true` for an
 * `archived` or a `deleted` board — it reports reachability and lets the caller
 * decide what lifecycle means. Trusting `allowed` by itself would let edits into
 * a deleted board.
 */
export const isWritable = (grant: GrantLike): boolean =>
  grant.allowed && grant.lifecycle === "active" && [...grant.capabilities].includes("edit");

/** Whether a grant permits reading at all. Archived boards stay readable. */
export const isReadable = (grant: GrantLike): boolean =>
  grant.allowed && grant.lifecycle !== "deleted" && [...grant.capabilities].includes("view");
