/**
 * The forge ACCESS GATE (audit S-01).
 *
 * Authentication (a valid Matrix token) is not authorisation. Without this gate,
 * ANY authenticated Matrix user reaches the whole forge. When a `FORGE_ACCESS_ROOM`
 * is configured, the gateway admits a user only if their Matrix identity is a
 * member of that room (or space — a space is itself a room in Matrix).
 *
 * Membership is proved the way acl-bridge does it: with the user's OWN Matrix
 * token, against the homeserver, with NO privileged credentials. The homeserver —
 * not this service — is the authority, so a compromise here grants no access the
 * caller did not already have. This mirrors `room-access.readBoardRoom`: reading a
 * room's state event with the user's token succeeds only for someone who can see
 * that room's state, so ONE call proves membership.
 *
 * The `FetchLike` shape is kept local (rather than importing acl-bridge's) so this
 * module has no dependency on the bridge — the check is a plain homeserver call.
 */

export type FetchLike = (
  url: string,
  init?: { headers: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * Thrown when the homeserver did NOT answer the membership question (a 401, 429,
 * 5xx, or a network error). A non-answer is not a denial: the caller must retry
 * or fail closed with a retryable status, never read it as "not a member".
 * Distinct from the boolean `false`, which is the homeserver actually saying "no".
 */
export class MembershipUnavailableError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "MembershipUnavailableError";
    if (status !== undefined) this.status = status;
  }
}

/**
 * Whether `userId` is a JOINED member of `roomId`, checked with the user's OWN
 * `userToken`.
 *
 * Reads the caller's own `m.room.member` state event. The homeserver returns it
 * only to someone who can see that room's state, so:
 *
 * - **200 with `membership: "join"`** is the only "yes". An `"invite"`, `"leave"`
 *   or `"ban"` state event is readable but is NOT membership — an invited or
 *   removed user must not reach the forge — so each returns `false`.
 * - **403 or 404** are the homeserver saying "no": the user cannot see the room,
 *   or it does not exist from their view. Both return `false` indistinguishably,
 *   exactly as `room-access.readBoardRoom` does — telling them apart would leak
 *   whether a room exists to someone who cannot see it.
 * - **Every other non-OK status (401, 429, 5xx)** is NOT an answer and THROWS
 *   `MembershipUnavailableError`. A rate-limited or briefly-down homeserver has
 *   not said "no", and converting "no answer" into a denial would be a permission
 *   decision made from a response nobody read.
 *
 * The token travels in the `Authorization` header, never the URL. Both ids are
 * percent-encoded: a room id begins with `!` and contains `:`, and interpolating
 * either raw would let a crafted value walk out of the intended endpoint.
 */
export const isRoomMember = async (
  homeserver: string,
  userToken: string,
  roomId: string,
  userId: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<boolean> => {
  const url =
    `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}` +
    `/state/m.room.member/${encodeURIComponent(userId)}`;
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${userToken}` } });

  if (res.ok) {
    const body: unknown = await res.json();
    const membership =
      typeof body === "object" && body !== null
        ? (body as { membership?: unknown }).membership
        : undefined;
    // A readable member event that is not a "join" is a real answer, and it is
    // "no": invited/left/banned users are not members for the purpose of this gate.
    return membership === "join";
  }
  // The homeserver refusing to show the room's state to this user IS the answer.
  if (res.status === 403 || res.status === 404) return false;
  throw new MembershipUnavailableError(
    `Cannot determine membership of ${roomId} for ${userId}: ` +
      `homeserver returned ${String(res.status)}`,
    res.status,
  );
};
