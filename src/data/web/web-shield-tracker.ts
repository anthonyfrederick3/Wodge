import { MatrixEventEvent } from "matrix-js-sdk";
import type { EventTimeline, MatrixClient, MatrixEvent, Room } from "matrix-js-sdk";
import { CryptoEvent } from "matrix-js-sdk/lib/crypto-api";
import type { EventDTO, EventShieldDTO } from "@chat/contracts/dtos/timeline";
import type { DataLayerEvent } from "@chat/contracts/events";
import { encryptionEnabledTs, roomHasEncryption } from "./search-helpers";
import { shieldFromEncryptionInfo } from "./shield-helpers";

interface ShieldTrackerDeps {
  /** The layer's LIVE client — read (not captured) so the session guard tracks the current session. */
  currentClient: () => MatrixClient | null;
  cryptoApiOf: (client: MatrixClient) => ReturnType<MatrixClient["getCrypto"]>;
  emit: (event: DataLayerEvent) => void;
  /** Build a timeline DTO for a late-decrypted event (WebDataLayer wraps eventToDto + reactionCache). */
  toTimelineDto: (event: MatrixEvent, room: Room, client: MatrixClient) => EventDTO | null;
}

/**
 * Authenticity shields (E2EE), extracted from the WebDataLayer god file (A5). Owns the shield
 * verdict cache, the `cryptoGeneration` counter (busted on trust changes), the set of txn ids WE
 * issued (so a server-forged cleartext "from yourself" is still shielded — N2), and the SDK
 * listeners that keep shields live (S2 trust-change re-shield, S3 late-decrypt re-emit).
 *
 * Reads the LIVE client via `currentClient()` so the listener session-guard still drops events
 * for a retired session. Crypto stays OUT of here: `cryptoApiOf` is injected, and the device
 * verdict (used by the devices list too) remains in the layer / future CryptoEngine.
 */
export class WebShieldTracker {
  private readonly ownTxnIds = new Set<string>();
  private cryptoGeneration = 0;
  private shieldCache = new Map<string, { generation: number; shield: EventShieldDTO | null }>();
  private detachListeners: (() => void) | null = null;
  private readonly currentClient: ShieldTrackerDeps["currentClient"];
  private readonly cryptoApiOf: ShieldTrackerDeps["cryptoApiOf"];
  private readonly emit: ShieldTrackerDeps["emit"];
  private readonly toTimelineDto: ShieldTrackerDeps["toTimelineDto"];

  constructor(deps: ShieldTrackerDeps) {
    this.currentClient = deps.currentClient;
    this.cryptoApiOf = deps.cryptoApiOf;
    this.emit = deps.emit;
    this.toTimelineDto = deps.toTimelineDto;
  }

  /** Remember a txn id WE issued (from send/edit) so its own cleartext echo isn't shielded (N2). */
  recordOwnTxn(txnId: string): void {
    this.ownTxnIds.add(txnId);
  }

  /** Wire the shield-refresh listeners for a freshly-established client. */
  attach(client: MatrixClient): void {
    this.detachListeners = this.wireShieldListeners(client);
  }

  /** Teardown on logout: stop listeners + drop the (session-scoped) shield verdict cache. */
  detach(): void {
    if (this.detachListeners) {
      this.detachListeners();
      this.detachListeners = null;
    }
    this.shieldCache.clear();
  }

  /** Compute + attach authenticity shields onto the given DTOs (called per timeline page). */
  async attachShields(
    client: MatrixClient,
    room: Room,
    rawEvents: ReturnType<EventTimeline["getEvents"]>,
    dtos: EventDTO[],
  ): Promise<void> {
    const crypto = this.cryptoApiOf(client);
    const getInfo = (
      crypto as { getEncryptionInfoForEvent?: (ev: MatrixEvent) => Promise<unknown> } | undefined
    )?.getEncryptionInfoForEvent;
    const cryptoUsable = crypto !== undefined && typeof getInfo === "function";
    const roomEncrypted = roomHasEncryption(room);
    // Nothing can be shielded: not an encrypted room AND no crypto to consult.
    if (!roomEncrypted && !cryptoUsable) return;
    const rawById = new Map<string, MatrixEvent>();
    for (const raw of rawEvents) {
      const id = raw.getId();
      if (id !== undefined) rawById.set(id, raw);
    }
    // When encryption was enabled — cleartext before this is legitimately
    // historical; `null` (unreadable) fails safe toward flagging.
    const encEnabledTs = roomEncrypted ? encryptionEnabledTs(room) : null;
    await Promise.all(
      dtos.map(async (dto) => {
        const raw = rawById.get(dto.id);
        if (raw === undefined) return;
        const isEncrypted = (raw as { isEncrypted?: () => boolean }).isEncrypted;
        const encrypted = typeof isEncrypted === "function" && isEncrypted.call(raw);
        if (encrypted) {
          if (!cryptoUsable) return;
          // Memoized by (event id, cryptoGeneration): a busy room fires a
          // timeline invalidation per reaction, and re-querying the crypto stack
          // for every event each time is wasteful. A trust change bumps the
          // generation (cache miss → re-query); a late decrypt evicts the entry.
          const cached = this.shieldCache.get(dto.id);
          if (cached?.generation === this.cryptoGeneration) {
            if (cached.shield !== null) dto.shield = cached.shield;
            return;
          }
          try {
            const shield = shieldFromEncryptionInfo(await crypto.getEncryptionInfoForEvent(raw));
            this.shieldCache.set(dto.id, {
              generation: this.cryptoGeneration,
              shield: shield ?? null,
            });
            if (shield !== undefined) dto.shield = shield;
          } catch {
            // Authenticity unknown → no shield, and don't cache a transient read
            // failure (retry on the next refetch).
          }
          return;
        }
        // Cleartext message in an encrypted room, at/after encryption was enabled
        // (or when that time can't be read) → spoofing red flag. Skip OUR OWN
        // messages, which read as cleartext locally (matrix-js-sdk keeps the
        // sender's own message as its clear local echo — `isEncrypted()` is false
        // even though the wire form was encrypted): a still-sending echo has
        // `status !== null`, and an echo synced back carries the `txnId` we set at
        // send (matrix-js-sdk populates `getTxnId()` only for events WE originated,
        // preserved through reconciliation) — so `getTxnId() === undefined` means we
        // did NOT send it. We must NOT skip by sender id: a cleartext event's sender
        // is server-set, so a forged remote "message from yourself" (no local-echo
        // txnId) must still be shielded (S1). (Regression fix: without the txnId
        // check, every own message got a false `sent_in_clear` once it synced back.)
        const rawTxnId = raw.getTxnId();
        const isOurOwnEcho = rawTxnId !== undefined && this.ownTxnIds.has(rawTxnId);
        if (
          roomEncrypted &&
          raw.status === null &&
          !isOurOwnEcho &&
          (encEnabledTs === null || dto.ts >= encEnabledTs)
        ) {
          dto.shield = { colour: "red", code: "sent_in_clear" };
        }
      }),
    );
  }

  /**
   * Keep authenticity shields live (E2EE, M5 follow-up). Two SDK signals:
   *
   *  - `MatrixEventEvent.Decrypted` — an event that arrived encrypted just
   *    decrypted; its content AND shield can now be computed, so evict its
   *    stale shield-cache entry and re-emit it as a `timeline.event` so the open
   *    page refetches (S3: otherwise a late-decrypted event never gains a shield).
   *  - `CryptoEvent.{UserTrustStatusChanged,KeysChanged,DevicesUpdated}` — a
   *    sender's device trust or our own cross-signing changed, which can flip
   *    shields on already-rendered messages in any room; bump `cryptoGeneration`
   *    (busting the shield cache) and signal every open timeline to re-shield
   *    (S2: otherwise shields stay stale until unrelated activity refetches).
   *
   * Returns a detach fn; structural guard keeps fakes without `on/off` inert.
   */
  private wireShieldListeners(client: MatrixClient): (() => void) | null {
    // A loose emitter view: the real client's on/off are typed with per-event
    // unions that don't accept CryptoEvent + MatrixEventEvent together, and the
    // test fakes implement only a plain on/off. Cast once, structural-guard it.
    const emitter = client as unknown as {
      on?: (e: string, h: (...a: unknown[]) => void) => void;
      off?: (e: string, h: (...a: unknown[]) => void) => void;
    };
    if (typeof emitter.on !== "function" || typeof emitter.off !== "function") return null;

    const onDecrypted = (...args: unknown[]): void => {
      if (this.currentClient() !== client) return;
      const event = args[0] as MatrixEvent;
      const id = event.getId();
      if (id !== undefined) this.shieldCache.delete(id);
      const roomId = event.getRoomId();
      const room = roomId !== undefined ? client.getRoom(roomId) : null;
      if (roomId === undefined || room === null) return;
      const dto = this.toTimelineDto(event, room, client);
      if (dto) this.emit({ type: "timeline.event", roomId, event: dto });
    };
    const onTrustChanged = (): void => {
      if (this.currentClient() !== client) return;
      this.cryptoGeneration += 1;
      this.emit({ type: "timeline.trust_changed" });
    };

    const trustEvents: string[] = [
      CryptoEvent.UserTrustStatusChanged,
      CryptoEvent.KeysChanged,
      CryptoEvent.DevicesUpdated,
    ];
    emitter.on(MatrixEventEvent.Decrypted, onDecrypted);
    for (const e of trustEvents) emitter.on(e, onTrustChanged);
    return () => {
      emitter.off?.(MatrixEventEvent.Decrypted, onDecrypted);
      for (const e of trustEvents) emitter.off?.(e, onTrustChanged);
    };
  }
}
