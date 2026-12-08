import type { Authoriser, ConnectionGrant } from "./authorise.js";
import type { JamRooms, RoomMember } from "./rooms.js";
import type { SceneElement } from "./reconcile.js";
import type { Tickets } from "./ticket.js";

/**
 * One socket's life: redeem, authorise, join, relay, re-grade, leave.
 *
 * The credential arrives in the `Sec-WebSocket-Protocol` header — the one header
 * a browser can set on a WebSocket handshake — never in the URL, which is written
 * to reverse-proxy logs, browser history and every diagnostic that records a
 * request target. And it is a TICKET, not a Matrix token: short-lived, one board,
 * one use, so a leaked URL exposes a credential that is already expired and could
 * only ever have opened one board. The rejected fallback — the Matrix token over
 * the subprotocol — is recorded in the plan so it is not revisited by accident:
 * it leaves a long-lived account credential in client connection state and relay
 * memory for the life of every open board.
 */

/** What the connection needs of a socket — `ws` satisfies it, and so does a fake. */
export interface JamSocket {
  send(data: string): void;
  close(code: number, reason: string): void;
  onMessage(handler: (data: string) => void): void;
  onClose(handler: () => void): void;
}

export interface ConnectionRequest {
  /** Path and query, as the upgrade request carried it. */
  readonly url: string;
  /** The offered subprotocols, already split. */
  readonly protocols: readonly string[];
}

/** The prefix a client mounts its ticket under in the subprotocol list. */
const TICKET_PROTOCOL = "jam.ticket.";

/** What the server SELECTS — fixed, never an echo of the credential. */
export const SELECTED_PROTOCOL = "jam.v1";

/**
 * Consecutive failed re-grades after which writes are refused.
 *
 * A revoked user writing through an outage is the failure that matters; a viewer
 * briefly shown tools whose writes are refused is not. So staleness refuses
 * WRITES and leaves the displayed grant alone.
 */
const STALE_AFTER = 3;

/**
 * Consecutive failures after which the socket closes.
 *
 * Refusing writes indefinitely against a bridge that never recovers leaves a
 * session that looks alive and can do nothing.
 */
const CLOSE_AFTER = 10;

export interface ConnectionDeps {
  readonly rooms: JamRooms;
  readonly authoriser: Authoriser;
  readonly tickets: Pick<Tickets, "redeem">;
  /** Display names come from the homeserver eventually; the id stands in now. */
  readonly displayNameFor?: (userId: string) => string;
  /**
   * How often a live connection is re-graded. Defaults to the bridge's cache
   * TTL: inside it a revalidation costs no homeserver round trip.
   */
  readonly revalidateMs?: number;
  readonly setInterval?: (handler: () => void, ms: number) => unknown;
  readonly clearInterval?: (handle: unknown) => void;
}

const boardFrom = (url: string): string | null => {
  const at = url.indexOf("?");
  if (at === -1) return null;
  const board = new URLSearchParams(url.slice(at + 1)).get("board");
  return board === null || board === "" ? null : board;
};

const ticketFrom = (protocols: readonly string[]): string | null => {
  for (const protocol of protocols) {
    if (protocol.startsWith(TICKET_PROTOCOL)) {
      const ticket = protocol.slice(TICKET_PROTOCOL.length);
      if (ticket !== "") return ticket;
    }
  }
  return null;
};

const grantChanged = (before: ConnectionGrant, after: ConnectionGrant): boolean =>
  before.canWrite !== after.canWrite ||
  before.capabilities.length !== after.capabilities.length ||
  before.capabilities.some((capability, index) => after.capabilities[index] !== capability);

export const handleConnection = async (
  socket: JamSocket,
  request: ConnectionRequest,
  deps: ConnectionDeps,
): Promise<void> => {
  const boardId = boardFrom(request.url);
  const ticket = ticketFrom(request.protocols);
  // BEFORE authorising, deliberately: an unauthenticated request must not reach
  // the ACL bridge at all, or an unauthenticated caller can probe it for timing.
  if (boardId === null || ticket === null) {
    socket.close(4400, "Missing board or credential");
    return;
  }

  let userId: string;
  try {
    // Redeemed for THIS board: a ticket proves who asked and for what, and one
    // minted for another board is refused before anything is graded.
    userId = deps.tickets.redeem(ticket, boardId).userId;
  } catch (cause) {
    socket.close(4401, cause instanceof Error ? cause.message : "Ticket refused");
    return;
  }

  // Still authorised, in full: a demotion between minting and connecting must
  // take effect. The ticket is identity, never permission.
  let grant: ConnectionGrant;
  try {
    grant = await deps.authoriser.forConnection(userId, boardId);
  } catch {
    // The bridge could not answer. This is a connection ATTEMPT — nothing is
    // established to preserve — so the honest response is "try again", not a
    // grant invented from no answer.
    socket.close(1013, "Authorisation is unavailable; try again");
    return;
  }
  if (!grant.allowed) {
    socket.close(4403, grant.reason ?? "Not permitted");
    return;
  }

  // The snapshot must be the FIRST frame: the client builds its whole session
  // state from it, and a roster arriving first describes the participants of a
  // scene the client does not yet hold. Joining broadcasts a roster to everyone
  // including the joiner, so frames are held until the snapshot is out.
  let snapshotSent = false;
  const heldBack: Record<string, unknown>[] = [];
  const member: RoomMember = {
    userId,
    displayName: deps.displayNameFor?.(userId) ?? userId,
    capabilities: grant.capabilities,
    send: (frame) => {
      if (!snapshotSent) {
        heldBack.push(frame);
        return;
      }
      socket.send(JSON.stringify(frame));
    },
  };

  let elements: readonly SceneElement[];
  try {
    elements = await deps.rooms.join(boardId, member);
  } catch {
    // The first join loads the scene, so a database that is down surfaces HERE —
    // and an escape would be an unhandled rejection, which in Node terminates
    // the whole process over one socket's bad luck. Retryable close: nothing
    // about the caller was refused.
    socket.close(1013, "The board could not be loaded; try again");
    return;
  }
  // The snapshot carries the server's FULL grant, not just canWrite. The
  // engine's grant starts unconstrained, so until the relay states one the shell
  // renders whatever the host allows — and a grant frame is only sent on CHANGE,
  // so connection is the one moment this must be complete.
  socket.send(
    JSON.stringify({
      type: "snapshot",
      elements,
      canWrite: grant.canWrite,
      capabilities: grant.capabilities,
    }),
  );
  snapshotSent = true;
  for (const frame of heldBack.splice(0)) member.send(frame);

  let staleFailures = 0;
  let closed = false;

  const shutDown = (code: number, reason: string): void => {
    if (closed) return;
    closed = true;
    if (timer !== undefined) (deps.clearInterval ?? clearInterval)(timer as never);
    deps.rooms.leave(boardId, member);
    socket.close(code, reason);
  };

  const revalidate = async (): Promise<void> => {
    let next: ConnectionGrant;
    try {
      next = await deps.authoriser.forConnection(userId, boardId);
    } catch {
      staleFailures += 1;
      // Refusing writes indefinitely against a bridge that never recovers
      // leaves a session that looks alive and can do nothing.
      if (staleFailures >= CLOSE_AFTER) shutDown(1013, "Authorisation is unavailable");
      return;
    }
    staleFailures = 0;
    if (!next.allowed) {
      // A definite denial is not staleness. This user was removed from the
      // room, so they have lost READ access — a still-joined socket goes on
      // delivering scene broadcasts, rosters and cursors to a person the
      // homeserver now refuses.
      shutDown(4403, next.reason ?? "Access was revoked");
      return;
    }
    if (grantChanged(grant, next)) {
      grant = next;
      member.send({ type: "grant", canWrite: grant.canWrite, capabilities: grant.capabilities });
    }
    // The ROOM is reconciled on EVERY successful answer, not only on change
    // relative to this socket's private grant: a departed sibling's demotion
    // may have rewritten this member's roster row, and an answer that looks
    // unchanged from here is exactly what corrects it. The room broadcasts only
    // when something actually differs, so this is noise-free; the client-facing
    // grant frame above stays change-only for the same reason.
    deps.rooms.updateCapabilities(boardId, member, next.capabilities);
  };

  const timer =
    deps.revalidateMs === undefined
      ? undefined
      : (deps.setInterval ?? setInterval)(() => void revalidate(), deps.revalidateMs);

  socket.onMessage((data) => {
    void (async () => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }

      if (frame.type === "cursor") {
        // Presence, not document: relayed, never persisted. Persisting would
        // write on every mouse move and leave a dead cursor in a stored scene.
        deps.rooms.broadcast(boardId, member, { ...frame, userId });
        return;
      }

      if (frame.type === "snapshot-take") {
        const requestId = frame.requestId;
        if (typeof requestId !== "string" || requestId === "") return;
        try {
          // Any connected member may snapshot: it persists a copy of a scene
          // they can already read, and writes nothing to the board.
          const snapshotId = await deps.rooms.takeSnapshot(boardId);
          member.send({ type: "snapshot-taken", requestId, snapshotId });
        } catch {
          member.send({ type: "snapshot-error", requestId, reason: "not-persisted" });
        }
        return;
      }

      if (frame.type === "snapshot-restore") {
        const requestId = frame.requestId;
        const snapshotId = frame.snapshotId;
        if (typeof requestId !== "string" || requestId === "") return;
        if (typeof snapshotId !== "string" || snapshotId === "") {
          member.send({ type: "snapshot-error", requestId, reason: "unknown-snapshot" });
          return;
        }
        const snapshot = await deps.rooms.loadSnapshot(snapshotId).catch(() => null);
        // ONE answer for absent and foreign: telling them apart would let a
        // viewer of one board probe which snapshot ids exist on others.
        if (snapshot === null || snapshot.boardId !== boardId) {
          member.send({ type: "snapshot-error", requestId, reason: "unknown-snapshot" });
          return;
        }
        // A READ, deliberately: the scene comes back as data and applying it is
        // an ordinary write through the same capability check as any other. A
        // server-side overwrite would be a write nobody authorised, on a board
        // the requester may only be able to view.
        member.send({ type: "snapshot-scene", requestId, elements: snapshot.elements });
        return;
      }

      if (frame.type !== "update") return;
      const updateId = frame.updateId;
      if (typeof updateId !== "string" || updateId === "") {
        // An unidentified update can be neither acknowledged nor retired — no
        // frame can be addressed to it, so nothing is applied either.
        return;
      }

      if (!grant.canWrite) {
        // The client already refuses to send this; enforcement here is what
        // makes that a convenience rather than the control. REJECTED rather
        // than dropped — a silent drop leaves the sender holding an edit
        // forever, showing work on a canvas nobody else will ever see.
        member.send({ type: "reject", updateId, reason: "no-write-capability" });
        return;
      }
      if (staleFailures >= STALE_AFTER) {
        // The displayed grant stays as it was: a viewer briefly shown tools
        // whose writes are refused is not the failure that matters, and the
        // grant frame's absence is what tells the tests apart.
        member.send({ type: "reject", updateId, reason: "authorisation-stale" });
        return;
      }

      if (deps.rooms.hasApplied(boardId, updateId)) {
        // The ack was lost and the client resent — the ordinary consequence of
        // acknowledging at all. Acked again, applied and broadcast never: a
        // client that retires on ack MUST resend what it never heard about.
        member.send({ type: "ack", updateId });
        return;
      }

      const elementsIn = Array.isArray(frame.elements) ? (frame.elements as SceneElement[]) : null;
      if (elementsIn === null) return;

      try {
        await deps.rooms.apply(boardId, updateId, elementsIn);
      } catch {
        // An ack the store did not earn is the worst frame this relay can send:
        // the client retires the edit and nothing holds it anywhere.
        member.send({ type: "reject", updateId, reason: "not-persisted" });
        return;
      }
      // Persist, THEN broadcast, THEN ack. Broadcasting first shows everyone an
      // edit that may not survive; acking first tells the sender to stop
      // holding an edit a crash can still lose.
      deps.rooms.broadcast(boardId, member, { type: "update", updateId, elements: elementsIn });
      member.send({ type: "ack", updateId });
    })();
  });

  socket.onClose(() => {
    shutDown(1000, "closed");
  });
};
