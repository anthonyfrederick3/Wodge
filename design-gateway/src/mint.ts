import { grantFingerprint, isReadable, type GrantLike } from "./grant.js";
import type { Identities } from "./identity.js";
import type { Tickets } from "./ticket.js";

/**
 * `POST /design/ticket` — the one place a Matrix credential is presented.
 *
 * The client sends its Matrix bearer and a board id, and gets back a ticket. It
 * never sends anything else, and critically it never NAMES anything else: the
 * file, the capabilities and the freshness facts are all derived here from the
 * grant and bound into the signature. A client that could ask for a `root` or a
 * capability would be granting itself access, which is the thing this prevents.
 *
 * The Matrix token is used once, to learn who the caller is, and is then
 * discarded — the strongest form of "we do not retain it" being that nothing
 * downstream is ever given it.
 */

export interface MintRequest {
  readonly boardId: string | undefined;
  /** The user's Matrix access token, from the Authorization header. */
  readonly matrixToken: string | undefined;
}

export interface MintResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export interface MintDeps {
  readonly tickets: Tickets;
  readonly identities: Identities;
  /** Matrix token → user id. Throws with `code: "invalid-token"` when rejected. */
  readonly verifyMatrixToken: (token: string) => Promise<string>;
  /** Freshly derive the grant for this user and board. */
  readonly grade: (userId: string, boardId: string) => Promise<GrantLike>;
  /** The room whose ACL governs this board. */
  readonly roomOf: (boardId: string) => string | null;
  /** board → Penpot file, and the mapping's own version. */
  readonly resolveBoard: (boardId: string) => Promise<{ fileId: string; mappingVersion: string }>;
}

/** The mount target the editor needs, all server-derived. */
export interface MountTarget {
  readonly fileId: string;
  readonly pageId: string;
  readonly teamId: string;
}

/**
 * A rejected token is a 401; anything else that goes wrong asking is a 503.
 *
 * Mirrors jam-sync's taxonomy, and matched structurally rather than by importing
 * the error class, so the bridge's internals stay swappable.
 */
const isInvalidToken = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  (cause as { code?: unknown }).code === "invalid-token";

/**
 * The design service is not yet in this board's room.
 *
 * Distinct from a generic outage: the grade could not be derived because the
 * room has not admitted the service (no invite to accept yet), which a client
 * should surface as "being provisioned, retry shortly" rather than as a fault.
 * Matched by name so the mint stays decoupled from the provisioner's module.
 */
const isProvisioning = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  (cause as { name?: unknown }).name === "ProvisioningError";

export const handleMint = async (deps: MintDeps, request: MintRequest): Promise<MintResponse> => {
  if (request.matrixToken === undefined || request.matrixToken.length === 0) {
    return {
      status: 401,
      body: { error: "unauthorized", reason: "no Matrix credential presented" },
    };
  }
  if (request.boardId === undefined || request.boardId.length === 0) {
    return { status: 400, body: { error: "bad-request", reason: "no board id" } };
  }

  const roomId = deps.roomOf(request.boardId);
  if (roomId === null) {
    return { status: 400, body: { error: "bad-request", reason: "not a board id" } };
  }

  let userId: string;
  try {
    userId = await deps.verifyMatrixToken(request.matrixToken);
  } catch (cause) {
    if (isInvalidToken(cause)) {
      return {
        status: 401,
        body: { error: "unauthorized", reason: "Matrix rejected the credential" },
      };
    }
    return {
      status: 503,
      body: { error: "unavailable", reason: "could not verify the credential" },
    };
  }
  // From here on the Matrix token is never referenced again.

  let grant: GrantLike;
  try {
    grant = await deps.grade(userId, request.boardId);
  } catch (cause) {
    if (isProvisioning(cause)) {
      // 424 Failed Dependency: the mint depends on the service being admitted to
      // the room, which has been requested but has not completed. A retry once
      // the invite is accepted (by this call's join, the recovery sweep, or the
      // next open) succeeds — distinct from a 503, which says nothing did.
      return {
        status: 424,
        body: {
          error: "room-not-provisioned",
          reason:
            "the design service is not yet a member of this board's room; it has been asked to join",
        },
      };
    }
    return {
      status: 503,
      body: { error: "unavailable", reason: "could not derive authorisation" },
    };
  }

  if (!isReadable(grant)) {
    // Covers both "not a member" and "the board is deleted" — from the client's
    // point of view there is nothing here, and saying which would leak whether
    // a board exists.
    return { status: 403, body: { error: "forbidden", reason: "no access to this board" } };
  }

  let resolved: { fileId: string; mappingVersion: string };
  try {
    resolved = await deps.resolveBoard(request.boardId);
  } catch {
    return { status: 503, body: { error: "unavailable", reason: "could not resolve the board" } };
  }

  // Provision the Penpot profile and admit it to the file. This is the step that
  // makes signing into Chat the only sign-in: it happens here, server-side, on
  // the user's behalf, and produces nothing the browser ever sees. Admission
  // creates the board's file on first open and returns the mount target (its
  // page and team) — the one thing the browser IS told, because it cannot be
  // derived client-side.
  let target: MountTarget;
  try {
    target = (await deps.identities.forBoard(userId, resolved.fileId)).target;
  } catch {
    return {
      status: 503,
      body: { error: "unavailable", reason: "could not prepare the design profile" },
    };
  }

  const { token, expiresAt } = deps.tickets.issue({
    userId,
    boardId: request.boardId,
    root: resolved.fileId,
    // The file's team, bound into the ticket so the gateway can allow the editor
    // to read exactly this one team (get-team) and no other — the team read the
    // embed boot needs, scoped the same way file reads are scoped to `root`.
    teamId: target.teamId,
    capabilities: [...grant.capabilities],
    grantFingerprint: grantFingerprint({ userId, roomId, resourceId: request.boardId }, grant),
    mappingVersion: resolved.mappingVersion,
  });

  // `expiresAt` lets the client renew before expiry instead of re-minting per
  // request; `target` is what the editor mounts (file, page, and the team
  // initialize-team needs), resolved server-side so no client pointer is trusted.
  return {
    status: 200,
    body: { ticket: token, expiresAt, target },
  };
};
