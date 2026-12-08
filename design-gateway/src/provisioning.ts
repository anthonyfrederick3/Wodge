/**
 * Getting the design service account into a board's room — the one thing the
 * gateway cannot grade without.
 *
 * The gateway reads a board's room state with its OWN service credential to
 * decide what a user may do (acl-bridge). Matrix only lets a *joined* member
 * read that state, so a room the service has not joined answers 403 to every
 * read, and the grade throws `unavailable` rather than a denial — correctly, but
 * uselessly, because no user of that room can open a design board until the
 * service is in it.
 *
 * The design principal is deliberately SEPARATE from the jam relay's (least
 * privilege: revoking or compromising one must not touch the other, and audit
 * logs must name which service read a room). So it needs its own way in. Chat
 * invites it when the first design board is created; this module is the other
 * half — the service accepting that invite:
 *
 *   - `ensureJoined` accepts a pending invite on demand, the moment a mint finds
 *     the service locked out, and reports whether an invite was even there to
 *     accept. Concurrent first-opens of the same room collapse onto ONE join.
 *   - `sweepInvites` accepts every pending invite in the background, so a room
 *     recovers even with no mint traffic, and — because Synapse holds the
 *     invites, not this process — a gateway restart re-discovers them for free.
 *
 * A join needs no local state: the invite lives on the homeserver, the join is
 * idempotent, and "already joined" and "just joined" are the same 200. That is
 * what makes both paths restart-safe without a database.
 */

/** Raised when the service has no invite to accept — the room is not yet provisioned. */
export class ProvisioningError extends Error {
  readonly roomId: string;
  constructor(roomId: string) {
    super(`the design service has not been admitted to room ${roomId}`);
    this.name = "ProvisioningError";
    this.roomId = roomId;
  }
}

/** "joined" — the service is now in the room. "no-invite" — nothing to accept. */
export type JoinOutcome = "joined" | "no-invite";

export interface ProvisionerConfig {
  readonly homeserver: string;
  /** The DESIGN service account's token — never the jam relay's. */
  readonly serviceToken: string;
  readonly fetchImpl?: typeof fetch;
  /** How often the background sweep accepts pending invites. Default 30s. */
  readonly recoveryIntervalMs?: number;
  readonly log?: (message: string) => void;
}

export interface Provisioner {
  /**
   * Accept a pending invite to `roomId`, if one exists. Concurrent calls for the
   * same room share ONE in-flight join. Resolves "joined" or "no-invite";
   * REJECTS only on a transient homeserver fault, which the caller retries.
   */
  readonly ensureJoined: (roomId: string) => Promise<JoinOutcome>;
  /** Accept every currently-pending invite. The recovery loop's one tick. */
  readonly sweepInvites: () => Promise<void>;
  readonly startRecovery: () => void;
  readonly stopRecovery: () => void;
}

export const createProvisioner = (config: ProvisionerConfig): Provisioner => {
  const fetchImpl = config.fetchImpl ?? fetch;
  const log = config.log ?? (() => undefined);
  const interval = config.recoveryIntervalMs ?? 30_000;
  const authed = { authorization: `Bearer ${config.serviceToken}` };

  // roomId -> the join currently in flight, so N concurrent first-opens of the
  // same room make ONE join call, not N. Cleared when it settles so a later,
  // genuinely separate attempt is not answered from a stale promise.
  const inFlight = new Map<string, Promise<JoinOutcome>>();

  const doJoin = async (roomId: string): Promise<JoinOutcome> => {
    const res = await fetchImpl(
      `${config.homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/join`,
      { method: "POST", headers: { ...authed, "content-type": "application/json" }, body: "{}" },
    );
    if (res.ok) return "joined";
    // 403 is the room saying "you have no invite": a private room cannot be
    // joined without one, so this is "not provisioned yet" — a real answer, not a
    // fault, and not retryable until an invite arrives.
    if (res.status === 403) return "no-invite";
    // 401/429/5xx/network: the homeserver did not answer. Retryable — throw so
    // the caller treats it as an outage, never as "no access".
    throw new Error(`joining ${roomId} answered ${String(res.status)}`);
  };

  const ensureJoined = (roomId: string): Promise<JoinOutcome> => {
    const held = inFlight.get(roomId);
    if (held !== undefined) return held;
    const attempt = doJoin(roomId).finally(() => {
      // Only clear our own entry: a slower attempt that already replaced us must
      // not be evicted by our settle.
      if (inFlight.get(roomId) === attempt) inFlight.delete(roomId);
    });
    inFlight.set(roomId, attempt);
    return attempt;
  };

  // A filtered, non-blocking sync: invite state only, no timeline, no presence,
  // no account data — the smallest question that lists pending invites. Sent
  // without a `since` token so every tick sees the CURRENT invite set, which is
  // what makes a fresh process (post-restart) recover them with no stored cursor.
  const inviteFilter = encodeURIComponent(
    JSON.stringify({
      room: {
        invite_state: { types: ["m.room.member"] },
        timeline: { limit: 0 },
        state: { types: [] as string[] },
        ephemeral: { types: [] as string[] },
      },
      presence: { types: [] as string[] },
      account_data: { types: [] as string[] },
    }),
  );

  const sweepInvites = async (): Promise<void> => {
    const res = await fetchImpl(
      `${config.homeserver}/_matrix/client/v3/sync?timeout=0&filter=${inviteFilter}`,
      { headers: authed },
    );
    if (!res.ok) {
      // A sweep that could not read is not a sweep that found nothing. Skip this
      // tick; the next one retries. (A mint-triggered join covers the meantime.)
      log(`[provisioning] invite sweep answered ${String(res.status)}`);
      return;
    }
    const body = (await res.json()) as { rooms?: { invite?: Record<string, unknown> } };
    const invited = Object.keys(body.rooms?.invite ?? {});
    for (const roomId of invited) {
      try {
        const outcome = await ensureJoined(roomId);
        if (outcome === "joined") log(`[provisioning] joined ${roomId} from invite sweep`);
      } catch {
        // Transient; the next sweep retries this room.
      }
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const startRecovery = (): void => {
    if (timer !== undefined) return;
    const tick = (): void => {
      void sweepInvites().finally(() => {
        // Re-arm only while running: a stopRecovery between sweeps clears `timer`,
        // and this must not resurrect it.
        if (timer !== undefined) timer = setTimeout(tick, interval);
      });
    };
    timer = setTimeout(tick, interval);
  };
  const stopRecovery = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  return { ensureJoined, sweepInvites, startRecovery, stopRecovery };
};
