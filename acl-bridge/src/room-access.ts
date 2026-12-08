import { AclError } from "./errors.js";
import type { FetchLike } from "./verify-token.js";

const BOARD_STATE_TYPE = "us.teambespin.chat.board";

const authorized = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

/**
 * Whether this token's owner may reach `resourceId` in `roomId`.
 *
 * Reading a room's state event succeeds only for users who can see that room's
 * state, so **one call proves membership AND resource existence** — and the
 * homeserver, not this service, is what enforces it.
 *
 * **Only 403 and 404 mean "no".** They return `false` indistinguishably, since
 * telling them apart would reveal to a non-member whether a board id exists in
 * a room they cannot see.
 *
 * Every other non-OK status — 401, 429, 5xx — **throws**. A homeserver that is
 * rate-limiting or briefly down has not answered the question, and treating
 * "no answer" as "denied" is a permission decision made from a response nobody
 * read. Callers may retry a throw; they cannot retry a `false`.
 */
export const readBoardRoom = async (
  homeserver: string,
  token: string,
  resourceId: string,
  roomId: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<boolean> => {
  // Both ids are percent-encoded: a room id begins with `!` and contains `:`,
  // and a board id is caller-supplied. Interpolating either raw would let
  // `../../../admin/v1/users` walk out of the intended endpoint.
  const url =
    `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}` +
    `/state/${BOARD_STATE_TYPE}/${encodeURIComponent(resourceId)}`;
  const res = await fetchImpl(url, authorized(token));
  if (res.ok) return true;
  if (res.status === 403 || res.status === 404) return false;
  throw new AclError(
    "unavailable",
    `Cannot determine board access for ${resourceId} in ${roomId}: ` +
      `homeserver returned ${String(res.status)}`,
    res.status,
  );
};

/**
 * The user's power level in a room, defaulting to `users_default` then 0.
 *
 * Throws rather than defaulting when the state cannot be read: returning 0 on a
 * transient failure would silently demote a moderator, turning a network blip
 * into a permission decision made from a response nobody read.
 */
export const readPowerLevel = async (
  homeserver: string,
  token: string,
  roomId: string,
  userId: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<number> => {
  const url =
    `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}` +
    `/state/m.room.power_levels`;
  const res = await fetchImpl(url, authorized(token));
  if (!res.ok) {
    throw new AclError(
      "unavailable",
      `Cannot read power levels for ${roomId}: homeserver returned ${String(res.status)}`,
      res.status,
    );
  }

  const body: unknown = await res.json();
  if (typeof body !== "object" || body === null) return 0;
  const { users, users_default: usersDefault } = body as {
    users?: unknown;
    users_default?: unknown;
  };

  // Only a number is a power level. A malformed room sending `"50"` must not
  // become one: comparing a string against a numeric threshold does not do
  // what it appears to.
  const forUser =
    typeof users === "object" && users !== null
      ? (users as Record<string, unknown>)[userId]
      : undefined;
  if (typeof forUser === "number") return forUser;
  return typeof usersDefault === "number" ? usersDefault : 0;
};

export type BoardLifecycle = "active" | "archived" | "deleted";

const LIFECYCLES = new Set<string>(["active", "archived", "deleted"]);

/**
 * A 403 or 404 on state the SERVICE reads is not an answer about a user.
 *
 * The reads below are made with the service's own credential, so a refusal means
 * the service is not in the room — it was never invited, or was removed. Turning
 * that into a denial would lock out everyone in the room, which is exactly the
 * conclusion the room sweep is forbidden from drawing. Thrown so the caller can
 * tell "no" from "no answer".
 */
const cannotRead = (roomId: string, status: number): AclError =>
  new AclError(
    "unavailable",
    `Cannot read ${roomId} as the service: homeserver returned ${String(status)}`,
    status,
  );

/**
 * Another user's membership of a room, read with the SERVICE's credential.
 *
 * `null` means the room has no member event for them: they were never in it.
 * That is a real answer, and different from the service being unable to look —
 * which throws, because the service's own exclusion says nothing about theirs.
 *
 * A 200 that carries no `membership` also throws. `m.room.member` always has
 * one, so its absence is the homeserver failing to answer, and answering `null`
 * from it would deny a joined user AND cache that denial for the full TTL.
 *
 * The value is returned rather than reduced to a boolean. `"join"` is the only
 * membership that may open a board, but `"invite"`, `"leave"` and `"ban"` are
 * the difference between a user who has not accepted yet and one who was thrown
 * out, and a caller logging a refusal wants to say which.
 */
export const readMembership = async (
  homeserver: string,
  serviceToken: string,
  roomId: string,
  userId: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<string | null> => {
  const url =
    `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}` +
    `/state/m.room.member/${encodeURIComponent(userId)}`;
  const res = await fetchImpl(url, authorized(serviceToken));
  if (res.ok) {
    const body: unknown = await res.json();
    const membership =
      typeof body === "object" && body !== null
        ? (body as { membership?: unknown }).membership
        : undefined;
    // Only the 404 below establishes that no membership exists. A 200 without a
    // usable membership establishes nothing, and must not be reduced to one.
    if (typeof membership !== "string" || membership === "") {
      throw new AclError("malformed-response", `No usable membership for ${userId} in ${roomId}`);
    }
    return membership;
  }
  // 404 is the room answering: no member event for this user. Anything else,
  // 403 included, is the service being unable to ask.
  if (res.status === 404) return null;
  throw cannotRead(roomId, res.status);
};

/**
 * The board's lifecycle, read with the SERVICE's credential, or `null` if the
 * room holds no board by that id.
 *
 * Reported rather than acted on: whether an `archived` or `deleted` board may
 * still be opened is the caller's policy, and a lifecycle that denied here would
 * be indistinguishable from a board that does not exist.
 *
 * `null` means exactly one thing: the room HOLDS NO board by that id (404). An
 * event that exists with a lifecycle this version cannot read — malformed, or
 * invented by a newer client — THROWS instead. The distinction is destructive:
 * the relay's retention sweep deletes on null, so collapsing "unreadable" into
 * "absent" would let any member of an opted-in room destroy a board's stored
 * scene by writing garbage into its state event. The catalogue still refuses to
 * show such an entry; the sweep records it inconclusive and retries; and
 * introducing a new lifecycle remains an event-schema change taking the
 * ROADMAP's compatibility plan.
 *
 * A response that is not event content at all — a scalar, or an ARRAY, which
 * satisfies `typeof === "object"` and reads `lifecycle` as `undefined` — is
 * different: that is the homeserver failing to answer, not a member writing
 * nonsense, and it throws. The two look alike and only one is cacheable. The
 * catalogue's own parser excludes arrays for the same reason.
 */
export const readBoardLifecycle = async (
  homeserver: string,
  serviceToken: string,
  resourceId: string,
  roomId: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<BoardLifecycle | null> => {
  const url =
    `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}` +
    `/state/${BOARD_STATE_TYPE}/${encodeURIComponent(resourceId)}`;
  const res = await fetchImpl(url, authorized(serviceToken));
  if (res.ok) {
    const body: unknown = await res.json();
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new AclError(
        "malformed-response",
        `No usable board state for ${resourceId} in ${roomId}`,
      );
    }
    const { lifecycle } = body as { lifecycle?: unknown };
    if (typeof lifecycle === "string" && LIFECYCLES.has(lifecycle)) {
      return lifecycle as BoardLifecycle;
    }
    // An event that EXISTS with content this version cannot read is not the
    // same answer as no event at all — and the difference is destructive. The
    // relay's retention sweep deletes on null: collapsed, any member of an
    // opted-in room could destroy a board's stored scene by writing
    // lifecycle: "sort-of-deleted" into its state event. Thrown, the sweep
    // records the board inconclusive and retries; authorisation propagates it
    // as an outage rather than a denial.
    throw new AclError("malformed-response", `Unreadable lifecycle for ${resourceId} in ${roomId}`);
  }
  if (res.status === 404) return null;
  throw cannotRead(roomId, res.status);
};
