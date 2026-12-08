import { scopeOf } from "board-identity";

/**
 * What a connection may do with a board, graded from the relay's side.
 *
 * Takes a USER ID, not a token. The plan sketched `forConnection(token, boardId)`,
 * but that predates the ratified ticket scheme: a socket is revalidated for as long
 * as it stays open, which outlives any user credential safe to keep in relay
 * memory. The ticket names a verified user; the bridge grades that user with the
 * SERVICE's own token (`canAccessAsUser`); nothing here ever holds theirs.
 */

/** The slice of the ACL bridge this module needs — a fake states it in one line. */
export interface AuthoriserBridge {
  canAccessAsUser(
    userId: string,
    resourceId: string,
    roomId: string,
  ): Promise<{
    readonly allowed: boolean;
    readonly capabilities: ReadonlySet<string>;
    readonly lifecycle: string | null;
    readonly reason?: string;
  }>;
}

export interface ConnectionGrant {
  readonly allowed: boolean;
  readonly canWrite: boolean;
  /**
   * A JSON-safe ARRAY, not a Set. This grant crosses the socket verbatim — the
   * client's engine reports it upward as its capability event — and a Set
   * serialises to `{}`, which downstream reads as "no capabilities" for everyone.
   */
  readonly capabilities: readonly string[];
  readonly lifecycle: string | null;
  readonly reason?: string;
}

const denied = (reason: string): ConnectionGrant => ({
  allowed: false,
  canWrite: false,
  // `[]` on EVERY denial path, never undefined. If one path returned each,
  // roster construction downstream would behave differently depending on WHY
  // access failed — a bug reproducible under only one failure mode.
  capabilities: [],
  lifecycle: null,
  reason,
});

export const createAuthoriser = (deps: { readonly bridge: AuthoriserBridge }) => ({
  /**
   * Grade one user against one board, deriving the room from the board id.
   *
   * The claim is self-checking: the bridge reads the board's state event IN the
   * derived room, so a board that does not belong there simply is not found.
   * Taking the room from a separate field would let a member of one room open a
   * board id belonging to another and be graded against the room they named.
   *
   * An `unavailable` bridge PROPAGATES. Converted to a denial it would be
   * indistinguishable from a real one, and the connection handler must be able to
   * tell "you may not" from "we could not ask" — a denial closes the socket for
   * good, an outage leaves it open and asks again.
   */
  forConnection: async (userId: string, boardId: string): Promise<ConnectionGrant> => {
    const roomId = scopeOf(boardId);
    if (roomId === null) return denied("Not a board id");

    const grant = await deps.bridge.canAccessAsUser(userId, boardId, roomId);
    if (!grant.allowed) return denied(grant.reason ?? "Not permitted");

    // Deleted is a refusal, not a read-only view. The stored row outlives the
    // deletion by the retention window, which exists to make deletion
    // recoverable — serving reads from it would turn that window into a way for
    // anyone holding a board id to keep reading deleted content.
    if (grant.lifecycle === "deleted") return denied("That board was deleted");

    // Only "active" writes. Archive is reversible, so the scene stays readable —
    // but a write to an archived board changes something the room has retired.
    //
    // A lifecycle string this relay does not recognise is DEFENCE IN DEPTH, not a
    // live compatibility path: today's bridge maps unknown lifecycles to null and
    // denies as "no such board" before this branch can run, and the catalogue's
    // parser refuses the whole entry — that shared refusal IS the version-skew
    // policy, and changing it is an event-schema compatibility decision, not a
    // relay patch. If the bridge ever preserves unknown strings, read-only is
    // what this relay does with one, rather than writing into a state whose
    // rules it cannot know.
    const writable = grant.lifecycle === "active";

    // `edit` is removed from the CAPABILITIES, not just reflected in canWrite:
    // the shell renders tools from this array, and leaving edit in it shows tools
    // every use of which this same grant refuses. The filter is the single
    // source — canWrite is derived from it, so the two cannot disagree.
    const capabilities = [...grant.capabilities].filter(
      (capability) => writable || capability !== "edit",
    );

    return {
      allowed: true,
      canWrite: capabilities.includes("edit"),
      capabilities,
      lifecycle: grant.lifecycle,
    };
  },
});

export type Authoriser = ReturnType<typeof createAuthoriser>;
