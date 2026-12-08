import type {
  Capabilities,
  DesignTicket,
  ForgeSession,
  MatrixDataLayer,
  Unsubscribe,
} from "@chat/contracts/data-layer";
import type { AuditAction, AuditEntryDTO, AuditTarget } from "@chat/contracts/audit";
import type { DataLayerEvent, EventByType } from "@chat/contracts/events";
import type {
  EncryptionBootstrapDTO,
  EncryptionStateDTO,
  OwnDeviceDTO,
  ServerInfoDTO,
  SessionDTO,
  SsoFlowDTO,
} from "@chat/contracts/dtos/auth";
import type {
  AdminRoomDTO,
  AdminUserDTO,
  AdminUserUpdate,
  MemberDTO,
  PowerLevelsDTO,
  UserSearchResultDTO,
} from "@chat/contracts/dtos/admin";
import type { Page } from "@chat/contracts/dtos/page";
import type { PushStatusDTO } from "@chat/contracts/dtos/push";
import type {
  CreateRoomInput,
  PublicRoomDTO,
  RoomDTO,
  RoomDetailDTO,
  RoomFilter,
  RoomInviteDTO,
  RoomSettingsPatch,
  BoardEventContentDTO,
  BoardStateEventDTO,
  BoardCommentContentDTO,
  BoardCommentHistoryDTO,
  BoardThumbnailContentDTO,
  BoardThumbnailEventDTO,
  WorkspaceDocDTO,
  WorkspaceDocContentDTO,
  WorkspaceAclEntryDTO,
  WorkspaceGrantResultDTO,
} from "@chat/contracts/dtos/rooms";
import type { SearchHitDTO, SearchQueryDTO } from "@chat/contracts/dtos/search";
import { parseSearchQuery } from "@chat/contracts/search/query-parser";
import { isEmptyQuery, matchesFilters, searchNeedle } from "@chat/contracts/search/matcher";
import type {
  CreateSpaceInput,
  SpaceDTO,
  SpaceRoomDTO,
  SpaceTreeDTO,
} from "@chat/contracts/dtos/spaces";
import type { EventDTO, SendContentDTO, TimelineDTO } from "@chat/contracts/dtos/timeline";
import type { TypingDTO } from "@chat/contracts/dtos/typing";
import { invoke, unsupported } from "./tauri-invoke";
import { DataLayerError } from "../errors";
import { passphraseStrength } from "../../lib/passphrase-strength";
import { DataLayerEmitter } from "../event-emitter";
import { bridgeTauriEvents } from "./tauri-events";
import { AuditRecorder } from "../web/audit-recorder";

/**
 * The native (Tauri) data layer. Most contract methods are not yet wired to a
 * Rust `#[tauri::command]`, so they reject through the shared `unsupported`
 * helper; a small verified set delegates to `invoke` (Tauri IPC). Event
 * subscriptions fan out through the shared {@link DataLayerEmitter}.
 *
 * Params of the not-yet-wired stubs are underscore-prefixed to satisfy
 * `noUnusedParameters` (the codebase's `argsIgnorePattern: "^_"` convention).
 * Interface conformance is by parameter type + position, not name, so the
 * `implements MatrixDataLayer` contract still holds.
 */
export class TauriDataLayer implements MatrixDataLayer {
  private readonly events = new DataLayerEmitter();
  /**
   * Per-session, in-memory, non-authoritative audit log (parity with the web). Reuses the SHARED
   * AuditRecorder — heap-only (IL-4), hash-chained. Started when a session is established, cleared
   * on logout. The authoritative trail is server-side (Synapse→SIEM); this is an in-session view.
   */
  private auditRecorder: AuditRecorder | null = null;

  constructor() {
    // Wire the Rust sync-forwarder's events onto our bus. Fire-and-forget: the
    // Tauri listener attaches asynchronously; any deltas before it's ready are
    // covered by the first query's fetch, so nothing is lost.
    void bridgeTauriEvents((e) => {
      this.events.emit(e);
    });
  }

  subscribe<T extends DataLayerEvent["type"]>(
    event: T,
    handler: (e: EventByType<T>) => void,
  ): Unsubscribe {
    return this.events.subscribe(event, handler);
  }

  /** (Re)start the session's audit recorder from a session, or clear it (logout / no session). */
  private startAuditSession(session: SessionDTO | null): void {
    this.auditRecorder = session
      ? new AuditRecorder(
          { userId: session.userId, deviceId: session.deviceId },
          crypto.randomUUID(),
        )
      : null;
  }

  /**
   * Run a mutation, recording an audit entry with the outcome around it — the arg-derived path
   * (target/context known before the call). Mirrors the web's `auditedAction`, INCLUDING how it
   * classifies a rejection: `denied` for Forbidden (the homeserver refused on policy) and `failed`
   * otherwise (system/network), with a client-side `InvalidInput` recorded not at all because the
   * operation never reached the server — so it is neither. This used to flatten every rejection to
   * `failed`, which made the same refusal read differently depending on which build a user was on:
   * an auditor reconciling the two saw denials only from the web.
   */
  private async audited<T>(
    op: Promise<T>,
    action: AuditAction,
    target?: AuditTarget,
    context?: Record<string, unknown>,
  ): Promise<T> {
    const base = {
      action,
      ...(target !== undefined ? { target } : {}),
      ...(context !== undefined ? { context } : {}),
    };
    try {
      const result = await op;
      await this.auditRecorder?.record({ ...base, result: "success" });
      return result;
    } catch (err) {
      const code = DataLayerError.is(err) ? err.code : null;
      if (code !== "InvalidInput") {
        await this.auditRecorder?.record({
          ...base,
          result: code === "Forbidden" ? "denied" : "failed",
        });
      }
      throw err;
    }
  }

  // ─── Auth ──────────────────────────────────────────────────────────────
  discoverHomeserver(host: string): Promise<ServerInfoDTO> {
    return invoke<ServerInfoDTO>("discover_homeserver", { host });
  }

  registerAccount(server: string, username: string, password: string): Promise<void> {
    return invoke<undefined>("register_account", { server, username, password });
  }

  async loginPassword(server: string, username: string, password: string): Promise<SessionDTO> {
    const session = await invoke<SessionDTO>("login_password", { server, username, password });
    this.startAuditSession(session);
    return session;
  }

  loginSsoStart(server: string, idpId?: string): Promise<SsoFlowDTO> {
    // Starts the loopback listener + opens the system browser (in Rust); returns the URL + nonce.
    // idpId (when given) targets one identity provider directly (per-IdP button).
    return invoke<SsoFlowDTO>("login_sso_start", { server, idpId: idpId ?? null });
  }

  async loginSsoComplete(state: string, code: string): Promise<SessionDTO> {
    // The native flow passes an empty `code` — the Rust command blocks on the loopback capture
    // (see useLoginSso's Tauri branch). A non-empty code (web-parity) is honored too.
    const session = await invoke<SessionDTO>("login_sso_complete", { ssoState: state, code });
    this.startAuditSession(session);
    return session;
  }

  async logout(): Promise<void> {
    // The Rust `logout` command returns unit; `undefined` is assignable to
    // `void` (and avoids `invoke<void>`, which the void-type lint rejects).
    await invoke<undefined>("logout");
    this.startAuditSession(null); // drop the in-session audit log (IL-4: heap-only anyway)
  }

  async currentSession(): Promise<SessionDTO | null> {
    const session = await invoke<SessionDTO | null>("current_session");
    // Restore the recorder on a resumed session (relaunch), if not already running.
    if (session !== null && this.auditRecorder === null) this.startAuditSession(session);
    return session;
  }

  getEncryptionState(): Promise<EncryptionStateDTO> {
    return invoke<EncryptionStateDTO>("get_encryption_state");
  }

  async bootstrapEncryption(passphrase: string): Promise<EncryptionBootstrapDTO> {
    // UX-parity strength gate (the identical policy the Rust command enforces as the
    // non-bypassable backstop): reject a weak/empty passphrase before touching IPC.
    if (!passphraseStrength(passphrase).acceptable) {
      throw DataLayerError.of("InvalidInput", "Passphrase is too weak");
    }
    // The Rust command re-checks strength, then performs the passphrase-derived
    // `recovery().enable().with_passphrase()` (the login auto-mint is removed there) and
    // returns the base58 escrow.
    const result = await invoke<EncryptionBootstrapDTO>("bootstrap_encryption", { passphrase });
    await this.auditRecorder?.record({ action: "key_backup_created", result: "success" });
    return result;
  }

  async changeRecoveryPassphrase(passphrase: string): Promise<EncryptionBootstrapDTO> {
    // Same UX-parity strength gate as bootstrap; the Rust command re-checks it.
    if (!passphraseStrength(passphrase).acceptable) {
      throw DataLayerError.of("InvalidInput", "Passphrase is too weak");
    }
    // Native rotation via `recovery().reset_key().with_passphrase()` — rotates the default 4S key
    // to the new passphrase WITHOUT resetting the key backup (Codex #1). The previous recovery key
    // stops working. Returns the NEW key's base58 escrow.
    const result = await invoke<EncryptionBootstrapDTO>("change_recovery_passphrase", {
      passphrase,
    });
    await this.auditRecorder?.record({ action: "key_backup_created", result: "success" });
    return result;
  }

  restoreEncryption(recoveryKey: string): Promise<void> {
    return this.audited(
      invoke<undefined>("restore_encryption", { recoveryKey }),
      "key_backup_restored",
    );
  }

  resetEncryption(_password: string): Promise<EncryptionBootstrapDTO> {
    return unsupported("resetEncryption");
  }

  listOwnDevices(): Promise<OwnDeviceDTO[]> {
    return invoke<OwnDeviceDTO[]>("list_own_devices");
  }

  signOutDevice(deviceId: string, password: string): Promise<void> {
    return this.audited(
      invoke<undefined>("sign_out_device", { deviceId, password }),
      "device_removed",
      { deviceId },
    );
  }

  signOutOtherDevices(password: string): Promise<void> {
    return this.audited(
      invoke<undefined>("sign_out_other_devices", { password }),
      "device_removed",
      { deviceId: "all-other-devices" },
    );
  }

  // ─── Rooms / Spaces / DMs ──────────────────────────────────────────────
  listSpaces(): Promise<SpaceDTO[]> {
    // Real childCount (active m.space.child) + canManage (power threshold) — no stubs.
    return invoke<SpaceDTO[]>("list_spaces");
  }

  getSpaceTree(spaceId: string): Promise<SpaceTreeDTO> {
    return invoke<SpaceTreeDTO>("get_space_tree", { spaceId });
  }

  async createSpace(input: CreateSpaceInput): Promise<SpaceDTO> {
    const space = await invoke<SpaceDTO>("create_space", {
      name: input.name,
      visibility: input.visibility,
      invite: input.invite,
    });
    // The contract expects a mutation to emit so the UI refreshes immediately, not only when the
    // Rust sync-forwarder later echoes the change (parity with the web).
    this.events.emit({ type: "room.updated", roomId: space.id });
    await this.auditRecorder?.record({
      action: "room_created",
      result: "success",
      target: { roomId: space.id },
    });
    return space;
  }

  addRoomToSpace(spaceId: string, roomId: string, suggested: boolean): Promise<void> {
    return this.audited(
      invoke<undefined>("add_room_to_space", { spaceId, roomId, suggested }),
      "space_room_added",
      { spaceId, roomId },
      { suggested },
    );
  }

  removeRoomFromSpace(spaceId: string, roomId: string): Promise<void> {
    return this.audited(
      invoke<undefined>("remove_room_from_space", { spaceId, roomId }),
      "space_room_removed",
      { spaceId, roomId },
    );
  }

  getSpaceRooms(spaceId: string): Promise<SpaceRoomDTO[]> {
    return invoke<SpaceRoomDTO[]>("get_space_rooms", { spaceId });
  }

  // Not yet wired: the Rust list_rooms ignores RoomFilter (returns all joined) and
  // get_room returns only RoomDto, not the full RoomDetailDTO (joinRule /
  // historyVisibility / spaceIds). Left unsupported until the Rust honors the
  // filter + returns the full detail shape, so we never claim a partial/wrong DTO.
  async listRooms(filter: RoomFilter): Promise<RoomDTO[]> {
    // spaceId needs space-hierarchy resolution (lands with getSpaceTree) — reject
    // explicitly rather than silently returning unfiltered results (parity with web).
    if (filter.spaceId !== undefined) {
      throw DataLayerError.of("Unsupported", "Filtering rooms by spaceId is not implemented yet", {
        context: { field: "spaceId" },
      });
    }
    let rooms = await invoke<RoomDTO[]>("list_rooms");
    if (filter.isDm !== undefined) rooms = rooms.filter((r) => r.isDm === filter.isDm);
    // unread + lastActivityTs are real now: the native login subscribes the event cache, which
    // populates read_receipts.num_* and latest_event_timestamp (spike-verified).
    if (filter.hasUnread === true) rooms = rooms.filter((r) => r.unread.total > 0);
    if (filter.search !== undefined && filter.search !== "") {
      const needle = filter.search.toLowerCase();
      rooms = rooms.filter((r) => r.name.toLowerCase().includes(needle));
    }
    // Most-recent activity first (parity with the web / in-memory layers).
    rooms.sort((a, b) => b.lastActivityTs - a.lastActivityTs);
    return rooms;
  }

  getRoom(roomId: string): Promise<RoomDetailDTO> {
    return invoke<RoomDetailDTO>("get_room", { roomId });
  }

  listDms(): Promise<RoomDTO[]> {
    // isDm is derived server-side (m.direct); the shared filter does the work.
    return this.listRooms({ isDm: true });
  }

  async createDm(userId: string): Promise<RoomDTO> {
    const room = await invoke<RoomDTO>("create_dm", { userId });
    // Emit so the DM list refreshes immediately (parity with the web), not only on the sync echo.
    this.events.emit({ type: "room.updated", roomId: room.id });
    return room;
  }

  async createRoom(input: CreateRoomInput): Promise<RoomDTO> {
    const room = await invoke<RoomDTO>("create_room", {
      name: input.name,
      visibility: input.visibility,
      invite: input.invite,
      encrypted: input.encrypted ?? false,
    });
    await this.auditRecorder?.record({
      action: "room_created",
      result: "success",
      target: { roomId: room.id },
    });
    return room;
  }

  updateRoom(roomId: string, patch: RoomSettingsPatch): Promise<void> {
    // Only the provided fields go over; undefined omits (→ Rust None). Directory listing + alias
    // minting (web best-effort on going public) aren't mirrored — the join-rule is the core.
    return this.audited(
      invoke<undefined>("update_room", {
        roomId,
        name: patch.name,
        topic: patch.topic,
        visibility: patch.visibility,
      }),
      "room_setting_changed",
      { roomId },
      { fields: Object.keys(patch) },
    );
  }

  enableRoomEncryption(roomId: string): Promise<void> {
    return this.audited(
      invoke<undefined>("enable_room_encryption", { roomId }),
      "room_setting_changed",
      { roomId },
      { fields: ["encryption"] },
    );
  }

  async setRoomAvatar(roomId: string, image: Blob): Promise<void> {
    // Blob → bytes over the IPC bridge; Rust uploads + sets m.room.avatar in one call.
    const bytes = Array.from(new Uint8Array(await image.arrayBuffer()));
    await invoke<undefined>("set_room_avatar", { roomId, bytes, mime: image.type });
    // Mutation → emit so the room refreshes immediately (parity with the web).
    this.events.emit({ type: "room.updated", roomId });
  }

  async setProfileAvatar(image: Blob): Promise<void> {
    const bytes = Array.from(new Uint8Array(await image.arrayBuffer()));
    await invoke<undefined>("set_profile_avatar", { bytes, mime: image.type });
    // Nudge the cached session/current-user UI to refetch — currentSession now reports the new
    // avatarMxc (contract requires session.state after a profile change, parity with the web).
    this.events.emit({ type: "session.state", state: "online" });
  }

  async setDisplayName(name: string): Promise<void> {
    await invoke<undefined>("set_display_name", { name });
    // Refresh the cached current-user UI — currentSession now reports the new displayName.
    this.events.emit({ type: "session.state", state: "online" });
  }

  async uploadMedia(blob: Blob): Promise<string> {
    const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
    return invoke<string>("upload_media", { bytes, mime: blob.type });
  }

  async resolveMedia(mxc: string): Promise<Blob> {
    // Raw bytes fetched in Rust (in-memory, use_cache=false → never persisted) → an in-memory
    // Blob; the caller makes an object URL. Parity with the web's no-store fetch (IL-4).
    const bytes = await invoke<ArrayBuffer>("resolve_media", { mxc });
    return new Blob([bytes]);
  }

  searchPublicRooms(
    query: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<PublicRoomDTO>> {
    return invoke<Page<PublicRoomDTO>>("search_public_rooms", { query, cursor, limit });
  }

  searchUsers(term: string, limit: number): Promise<UserSearchResultDTO[]> {
    return invoke<UserSearchResultDTO[]>("search_users", { term, limit });
  }

  searchPublicSpaces(
    query: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<PublicRoomDTO>> {
    return invoke<Page<PublicRoomDTO>>("search_public_spaces", { query, cursor, limit });
  }

  async joinRoom(idOrAlias: string): Promise<RoomDTO> {
    const room = await invoke<RoomDTO>("join_room", { idOrAlias });
    await this.auditRecorder?.record({
      action: "join_room",
      result: "success",
      target: { roomId: room.id },
      context: { requested: idOrAlias },
    });
    return room;
  }

  leaveRoom(roomId: string): Promise<void> {
    return this.audited(invoke<undefined>("leave_room", { roomId }), "leave_room", { roomId });
  }

  listInvites(): Promise<RoomInviteDTO[]> {
    // Invited rooms → invite rows (inviter from invite_details); accept=joinRoom, decline=leaveRoom.
    return invoke<RoomInviteDTO[]>("list_invites");
  }

  // ─── Timeline / Messages ───────────────────────────────────────────────
  getTimeline(roomId: string, before: string | null, limit: number): Promise<TimelineDTO> {
    return invoke<TimelineDTO>("get_timeline", { roomId, before, limit });
  }

  sendMessage(roomId: string, content: SendContentDTO, txnId: string): Promise<EventDTO> {
    // SendContentDTO is text-only in MVP; the Rust command takes the plain body.
    return invoke<EventDTO>("send_message", { roomId, body: content.plain, txnId });
  }

  resendMessage(_roomId: string, _txnId: string): Promise<void> {
    return unsupported("resendMessage");
  }

  cancelMessage(_roomId: string, _txnId: string): Promise<void> {
    return unsupported("cancelMessage");
  }

  async editMessage(roomId: string, eventId: string, content: SendContentDTO): Promise<EventDTO> {
    // Now that get_timeline uses the aggregating Timeline (edits APPLIED, reactions folded), the
    // edit displays. Validate non-empty first (parity with the web) — async so the throw rejects.
    if (!content.plain.trim()) {
      throw DataLayerError.of("InvalidInput", "Cannot send an empty message");
    }
    return invoke<EventDTO>("edit_message", { roomId, eventId, body: content.plain });
  }

  redactMessage(roomId: string, eventId: string, reason: string | null): Promise<void> {
    // Redaction DOES display: get_timeline maps a redacted event to a redacted DTO, and the
    // room.updated → timeline invalidation refreshes the open view.
    return this.audited(
      invoke<undefined>("redact_event", { roomId, eventId, reason }),
      "redact_event",
      { roomId, eventId },
      reason !== null ? { reason } : undefined,
    );
  }

  addReaction(roomId: string, eventId: string, emoji: string): Promise<void> {
    // Reactions now DISPLAY (get_timeline folds them via the aggregating Timeline), so this is
    // safe to expose. The change surfaces on the next timeline fetch / sync-bridge refresh.
    return invoke<undefined>("add_reaction", { roomId, eventId, emoji });
  }

  removeReaction(roomId: string, eventId: string, emoji: string): Promise<void> {
    return invoke<undefined>("remove_reaction", { roomId, eventId, emoji });
  }

  markRead(
    roomId: string,
    eventId: string,
    options?: { receiptType?: "read" | "read.private" },
  ): Promise<void> {
    return invoke<undefined>("mark_read", {
      roomId,
      eventId,
      receiptType: options?.receiptType ?? "read",
    });
  }

  getReadMarker(roomId: string): Promise<string | null> {
    return invoke<string | null>("get_read_marker", { roomId });
  }

  getTyping(roomId: string): Promise<TypingDTO> {
    return invoke<TypingDTO>("get_typing", { roomId });
  }

  setTyping(roomId: string, typing: boolean): Promise<void> {
    return invoke<undefined>("set_typing", { roomId, typing });
  }

  // ─── Search ────────────────────────────────────────────────────────────
  async search(
    query: SearchQueryDTO,
    cursor: string | null,
    limit: number,
  ): Promise<Page<SearchHitDTO>> {
    // Shared pagination invariant — a non-positive page size is InvalidInput (web + in-memory too).
    if (!Number.isInteger(limit) || limit <= 0) {
      throw DataLayerError.of("InvalidInput", "limit must be a positive integer");
    }
    // The query LANGUAGE is shared: parse the operators HERE (same parser as the web) so both
    // layers behave identically, then hand the native command only what needs the live client —
    // the room-scope refs + the stripped free-text term.
    const ast = parseSearchQuery(query.raw);
    if (isEmptyQuery(ast)) return { items: [] };
    const term = searchNeedle(ast);
    // A filter-only query (no free text) needs the local scan — the web's encrypted-index extra,
    // not built natively — so it returns nothing rather than misfiring the server search.
    if (!term) return { items: [] };
    const page = await invoke<Page<SearchHitDTO>>("search", {
      term,
      roomRefs: ast.rooms,
      spaceRefs: ast.spaces,
      scope: query.scope,
      sort: query.sort,
      cursor,
      limit,
    });
    // Apply the event-level filters (from:/before:/after:/type:/has:) the server can't — shared
    // matcher, same as the web — and honor "oldest" (the server returns recent-first).
    const items = page.items.filter((hit) =>
      matchesFilters(
        { senderId: hit.senderId, ts: hit.ts, body: hit.snippet, msgType: hit.msgType },
        ast,
      ),
    );
    if (query.sort === "oldest") items.reverse();
    return page.nextCursor === undefined ? { items } : { items, nextCursor: page.nextCursor };
  }

  // ─── Admin ─────────────────────────────────────────────────────────────
  listMembers(roomId: string, cursor: string | null, limit: number): Promise<Page<MemberDTO>> {
    // presence/lastActiveTs are native-stubbed (offline/absent) until a presence sync lands.
    return invoke<Page<MemberDTO>>("list_members", { roomId, cursor, limit });
  }

  listBannedMembers(
    roomId: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<MemberDTO>> {
    return invoke<Page<MemberDTO>>("list_banned_members", { roomId, cursor, limit });
  }

  getPowerLevels(roomId: string): Promise<PowerLevelsDTO> {
    return invoke<PowerLevelsDTO>("get_power_levels", { roomId });
  }

  // ─── Boards ────────────────────────────────────────────────────────────

  listBoardEvents(roomId: string): Promise<BoardStateEventDTO[]> {
    return invoke<BoardStateEventDTO[]>("list_board_events", { roomId });
  }

  async putBoardEvent(
    roomId: string,
    boardId: string,
    content: BoardEventContentDTO,
  ): Promise<void> {
    await invoke<undefined>("put_board_event", { roomId, boardId, content });
    // The Rust side does NOT emit for this — the comment here used to claim it
    // did. The write is accepted by the server; this client's own room state
    // only carries it once sync delivers it, and the catalogue's subscriber
    // re-lists then. Emitting here as well is what every other state-mutating
    // method does, and it costs one extra listing in exchange for the case
    // where the echo is already local.
    this.events.emit({ type: "room.updated", roomId });
  }

  // Web-only tier: the desktop build embeds no CryptPad workspace surface. The
  // shapes changed (documents are user-owned and gateway-held, not room pads) but
  // the answer here did not.
  listWorkspaceDocs(): Promise<WorkspaceDocDTO[]> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  listWorkspaceDocsForRoom(): Promise<WorkspaceDocDTO[]> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  createWorkspaceDoc(): Promise<WorkspaceDocDTO> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  openWorkspaceDoc(): Promise<WorkspaceDocContentDTO> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  saveWorkspaceDoc(): Promise<void> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  setWorkspaceSessionKey(): Promise<string> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  renameWorkspaceDoc(): Promise<void> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  setWorkspaceDocLifecycle(): Promise<void> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  listWorkspaceAcl(): Promise<WorkspaceAclEntryDTO[]> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  grantWorkspaceAccess(): Promise<WorkspaceGrantResultDTO> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  revokeWorkspaceAccess(): Promise<void> {
    return Promise.reject(
      DataLayerError.of("Unsupported", "The workspace is not available on the desktop build"),
    );
  }

  boardsEnabled(roomId: string, level: number, managerLevel?: number): Promise<boolean> {
    return invoke<boolean>("boards_enabled", { roomId, level, managerLevel: managerLevel ?? null });
  }

  async enableBoards(roomId: string, level: number, managerLevel?: number): Promise<void> {
    await invoke<undefined>("enable_boards", { roomId, level, managerLevel: managerLevel ?? null });
    // Provisioning rewrites `m.room.power_levels`; same reasoning as above.
    this.events.emit({ type: "room.updated", roomId, changed: "permissions" });
  }

  listBoardThumbnails(roomId: string): Promise<BoardThumbnailEventDTO[]> {
    return invoke<BoardThumbnailEventDTO[]>("list_board_thumbnails", { roomId });
  }

  listBoardComments(roomId: string): Promise<BoardCommentHistoryDTO> {
    return invoke<BoardCommentHistoryDTO>("list_board_comments", { roomId });
  }

  loadOlderBoardComments(roomId: string): Promise<BoardCommentHistoryDTO> {
    return invoke<BoardCommentHistoryDTO>("load_older_board_comments", { roomId });
  }

  async sendBoardComment(roomId: string, content: BoardCommentContentDTO): Promise<string> {
    const eventId = await invoke<string>("send_board_comment", { roomId, content });
    // Its OWN kind, matching the other adapters.
    this.events.emit({ type: "room.updated", roomId, changed: "comments" });
    return eventId;
  }

  async putBoardThumbnail(
    roomId: string,
    boardId: string,
    content: BoardThumbnailContentDTO,
  ): Promise<void> {
    await invoke<undefined>("put_board_thumbnail", { roomId, boardId, content });
    // Same as putBoardEvent: a captured thumbnail should reach the tile without
    // waiting for whatever else happens to touch the room.
    this.events.emit({ type: "room.updated", roomId });
  }

  canEnableBoards(roomId: string, level: number, managerLevel?: number): Promise<boolean> {
    return invoke<boolean>("can_enable_boards", {
      roomId,
      level,
      managerLevel: managerLevel ?? null,
    });
  }

  getMembership(roomId: string, userId: string): Promise<string | null> {
    // Rust answers Ok(None) as null for "no membership event" — passed through
    // untouched, because null is the answer the boards UI acts on.
    return invoke<string | null>("get_membership", { roomId, userId });
  }

  /**
   * Minted in RUST, from the natively-held access token.
   *
   * The desktop build keeps that token in Rust precisely so the web bundle cannot
   * reach it. Passing it out to mint a ticket here would spend that property to
   * save duplicating twenty lines — so the request is made where the credential
   * already lives, and only the ticket crosses back.
   */
  boardSyncTicket(boardId: string): Promise<string> {
    return invoke<string>("mint_board_sync_ticket", { boardId });
  }

  /**
   * Minted through a command, like the jam ticket: the Matrix access token stays
   * in Rust, and only the gateway's answer ({ticket, expiresAt, target}) crosses
   * back. The `mint_design_ticket` command reads the design gateway URL from the
   * shell environment, the same shape as `mint_board_sync_ticket`.
   */
  designTicket(boardId: string): Promise<DesignTicket> {
    return invoke<DesignTicket>("mint_design_ticket", { boardId });
  }

  forgeSession(): Promise<ForgeSession> {
    // Web-only tier: the desktop build embeds no Forgejo behind the gateway.
    return Promise.reject(
      DataLayerError.of("Unsupported", "The forge is not available on the desktop build"),
    );
  }

  /**
   * The desktop's page origin is the shell, not the deployment, so the
   * same-origin default the web build derives from `location` points nowhere
   * here. The shell's environment (`CHAT_JAM_SYNC_URL`) is the one place that
   * knows where the relay is; `null` when unset, and opening a board then
   * fails at the mint with "no board sync service is configured" — the mint
   * command reads the same variable.
   */
  boardSyncUrl(): Promise<string | null> {
    return invoke<string | null>("board_sync_url");
  }

  getGlobalAccountData(
    type: string,
    expectedUserId?: string,
  ): Promise<Record<string, unknown> | null> {
    return invoke<Record<string, unknown> | null>("get_global_account_data", {
      eventType: type,
      expectedUserId: expectedUserId ?? null,
    });
  }

  async setGlobalAccountData(
    type: string,
    content: Record<string, unknown>,
    expectedUserId?: string,
  ): Promise<void> {
    await invoke<undefined>("set_global_account_data", {
      eventType: type,
      content,
      expectedUserId: expectedUserId ?? null,
    });
  }

  async setPowerLevel(roomId: string, userId: string, level: number): Promise<void> {
    await this.audited(
      invoke<undefined>("set_power_level", { roomId, userId, level }),
      "power_level_changed",
      { roomId, userId },
      { level },
    );
    // Emitted here as well as by the sync bridge: a consumer that fails closed
    // on a permission change should do so on the click, not a sync round-trip
    // later. Classified, so it is distinguishable from ordinary activity.
    this.events.emit({ type: "room.updated", roomId, changed: "permissions" });
  }

  async setInvitePowerLevel(roomId: string, level: number): Promise<void> {
    // Rust does the read-modify-write of m.room.power_levels; the room is the
    // whole target, since this policy belongs to no single user.
    await this.audited(
      invoke<undefined>("set_invite_power_level", { roomId, level }),
      "invite_policy_changed",
      { roomId },
      { level },
    );
    this.events.emit({ type: "room.updated", roomId, changed: "permissions" });
  }

  inviteUser(roomId: string, userId: string): Promise<void> {
    return this.audited(invoke<undefined>("invite_user", { roomId, userId }), "invite_member", {
      roomId,
      userId,
    });
  }

  kickMember(roomId: string, userId: string, reason: string | null): Promise<void> {
    return this.audited(
      invoke<undefined>("kick_member", { roomId, userId, reason }),
      "kick_member",
      { roomId, userId },
      reason !== null ? { reason } : undefined,
    );
  }

  banMember(roomId: string, userId: string, reason: string | null): Promise<void> {
    return this.audited(
      invoke<undefined>("ban_member", { roomId, userId, reason }),
      "ban_member",
      { roomId, userId },
      reason !== null ? { reason } : undefined,
    );
  }

  unbanMember(roomId: string, userId: string): Promise<void> {
    return this.audited(invoke<undefined>("unban_member", { roomId, userId }), "unban_member", {
      roomId,
      userId,
    });
  }

  redactEvent(roomId: string, eventId: string, reason: string | null): Promise<void> {
    // Moderator redaction of another user's event — same command as redactMessage.
    return this.audited(
      invoke<undefined>("redact_event", { roomId, eventId, reason }),
      "redact_event",
      { roomId, eventId },
      reason !== null ? { reason } : undefined,
    );
  }

  getAuditLog(
    roomId: string | null,
    cursor: string | null,
    limit: number,
  ): Promise<Page<AuditEntryDTO>> {
    if (this.auditRecorder === null) {
      return Promise.reject(DataLayerError.of("NotAuthenticated", "Not signed in"));
    }
    if (!Number.isInteger(limit) || limit <= 0) {
      return Promise.reject(DataLayerError.of("InvalidInput", "limit must be a positive integer"));
    }
    // In-session view (parity with the web); the authoritative trail is server-side.
    return Promise.resolve(this.auditRecorder.list(roomId, cursor, limit));
  }

  // ─── Server admin ──────────────────────────────────────────────────────
  isServerAdmin(): Promise<boolean> {
    // A real probe now (parity with the web): the command asks the Synapse admin API for the
    // smallest page — 200 = admin, anything else = no console. Never throws.
    return invoke<boolean>("is_server_admin");
  }

  listUsers(cursor: string | null, limit: number): Promise<Page<AdminUserDTO>> {
    return invoke<Page<AdminUserDTO>>("list_users", { cursor, limit });
  }

  deactivateUser(userId: string): Promise<void> {
    return this.audited(invoke<undefined>("deactivate_user", { userId }), "user_deactivated", {
      userId,
    });
  }

  resetUserPassword(userId: string, newPassword: string): Promise<void> {
    // No password material in the audit entry — action + target only (parity with the web).
    return this.audited(
      invoke<undefined>("reset_user_password", { userId, newPassword }),
      "user_password_reset",
      { userId },
    );
  }

  updateAdminUser(userId: string, patch: AdminUserUpdate): Promise<void> {
    // Self-guard (no changing your own admin flag) is enforced Rust-side, as
    // with deactivate. The audit action reflects what changed — an admin-flag
    // change is a privilege event, a profile clear is a separate, lower one.
    const action = patch.admin !== undefined ? "user_admin_changed" : "user_profile_cleared";
    // Context carries grant-vs-revoke / name-vs-avatar and a combined patch's
    // profile half, which the single action can't (parity with the web). No PII.
    const context = {
      ...(patch.admin !== undefined ? { admin: patch.admin } : {}),
      ...(patch.displayName !== undefined ? { clearedDisplayName: patch.displayName === "" } : {}),
      ...(patch.avatarUrl !== undefined ? { clearedAvatarUrl: patch.avatarUrl === "" } : {}),
    };
    return this.audited(
      invoke<undefined>("update_admin_user", { userId, patch }),
      action,
      { userId },
      context,
    );
  }

  async createUser(
    localpart: string,
    password: string,
    displayName?: string,
  ): Promise<AdminUserDTO> {
    const user = await invoke<AdminUserDTO>("create_user", { localpart, password, displayName });
    await this.auditRecorder?.record({
      action: "user_created",
      result: "success",
      target: { userId: user.userId },
    });
    return user;
  }

  listAllRooms(cursor: string | null, limit: number): Promise<Page<AdminRoomDTO>> {
    return invoke<Page<AdminRoomDTO>>("list_all_rooms", { cursor, limit });
  }

  destroyRoom(roomId: string): Promise<void> {
    return this.audited(invoke<undefined>("destroy_room", { roomId }), "room_destroyed", {
      roomId,
    });
  }

  // ─── Push ──────────────────────────────────────────────────────────────
  enablePush(): Promise<PushStatusDTO> {
    return unsupported("enablePush");
  }

  disablePush(): Promise<void> {
    return unsupported("disablePush");
  }

  pushStatus(): Promise<PushStatusDTO> {
    return unsupported("pushStatus");
  }

  // ─── Runtime introspection ─────────────────────────────────────────────
  capabilities(): Capabilities {
    // Synchronous by contract — return an honest snapshot rather than throwing.
    // fileSystemStorage is now TRUE: the native layer persists an encrypted sqlite crypto/event
    // store + the session in the OS keychain (docs/data-at-rest-posture.md). The rest are the
    // point of this layer but aren't wired yet — flip each as its Rust command lands.
    return {
      tantivySearch: false,
      nativePush: false,
      backgroundSync: false,
      fileSystemStorage: true,
      typing: true,
    };
  }
}
