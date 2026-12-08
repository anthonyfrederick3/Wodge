import type { AuditEntryDTO } from "./audit";
import type { DataLayerEvent, EventByType } from "./events";
import type {
  EncryptionBootstrapDTO,
  EncryptionStateDTO,
  OwnDeviceDTO,
  ServerInfoDTO,
  SessionDTO,
  SsoFlowDTO,
} from "./dtos/auth";
import type {
  AdminRoomDTO,
  AdminUserDTO,
  AdminUserUpdate,
  MemberDTO,
  PowerLevelsDTO,
  UserSearchResultDTO,
} from "./dtos/admin";
import type { Page } from "./dtos/page";
import type { PushStatusDTO } from "./dtos/push";
import type {
  CreateRoomInput,
  PublicRoomDTO,
  RoomDTO,
  RoomDetailDTO,
  RoomFilter,
  RoomInviteDTO,
  RoomSettingsPatch,
  BoardCommentContentDTO,
  BoardCommentHistoryDTO,
  BoardEventContentDTO,
  BoardStateEventDTO,
  BoardThumbnailContentDTO,
  BoardThumbnailEventDTO,
  WorkspaceDocDTO,
  WorkspaceDocKind,
  WorkspaceDocContentDTO,
  WorkspaceAclEntryDTO,
  WorkspacePrincipalDTO,
  WorkspaceCapability,
  WorkspaceGrantResultDTO,
} from "./dtos/rooms";
import type { SearchHitDTO, SearchQueryDTO } from "./dtos/search";
import type { CreateSpaceInput, SpaceDTO, SpaceRoomDTO, SpaceTreeDTO } from "./dtos/spaces";
import type { EventDTO, SendContentDTO, TimelineDTO } from "./dtos/timeline";
import type { TypingDTO } from "./dtos/typing";

/**
 * Returned by `MatrixDataLayer.subscribe`. Calling this function detaches the
 * handler. Idempotent — calling it twice is safe.
 */
export type Unsubscribe = () => void;

/**
 * What the active data layer supports at runtime.
 *
 * The UI reads `capabilities()` to choose whether to render features that one
 * platform implements but the other does not yet. This is the only place the
 * UI sees platform-specific behavior — everything else flows through the
 * interface methods uniformly.
 */
export interface Capabilities {
  /** Tantivy-backed full-text search (mobile). Web uses a simpler IndexedDB index. */
  tantivySearch: boolean;
  /** Native APNS/FCM push transport (mobile). Web uses Web Push via service worker. */
  nativePush: boolean;
  /** Sustained background sync beyond the foreground tab (mobile only in MVP). */
  backgroundSync: boolean;
  /** Filesystem-backed storage (mobile sled/sqlite). Web uses IndexedDB. */
  fileSystemStorage: boolean;
  /** Typing indicators: getTyping/setTyping + the `typing.changed` event stream. */
  typing: boolean;
}

/** What the design gateway returns when it mints a board's ticket. */
export interface DesignTicket {
  /** The opaque credential the editor presents on every gateway request. */
  readonly ticket: string;
  /** Epoch ms the ticket expires; the caller renews before this, not per request. */
  readonly expiresAt: number;
  /** The file, page, and team the editor mounts — all server-derived. */
  readonly target: {
    readonly fileId: string;
    readonly pageId: string;
    readonly teamId: string;
  };
}

/** What the forge gateway returns when it establishes a session (and sets the ticket cookie). */
export interface ForgeSession {
  /** Epoch ms the session cookie expires; the caller re-establishes before this. */
  readonly expiresAt: number;
}

/**
 * The contract every UI component depends on. Two implementations:
 *
 * - `TauriDataLayer` calls Tauri `invoke`/`listen`; the Rust core owns the
 *   `matrix-rust-sdk` instance, Tantivy index, sled storage, and audit emitter.
 * - `WebDataLayer` wraps `matrix-js-sdk` with `matrix-sdk-crypto-wasm` for
 *   E2EE, IndexedDB storage, and Web Push via service worker.
 *
 * The implementation is selected once at boot by `src/data/data-layer.ts`.
 * UI code never branches on platform — components, hooks, and tests work
 * against this interface only.
 *
 * Adding or modifying a method here is a coordinated change: both
 * implementations must be updated together, and the contract test suite under
 * `src/data/__contract__/` must add a case covering the new behavior before
 * either implementation is merged.
 */
export interface MatrixDataLayer {
  // ─── Auth ──────────────────────────────────────────────────────────────
  /** Resolve `host` (a server URL or `@user:domain`) to its `.well-known` info. */
  discoverHomeserver(host: string): Promise<ServerInfoDTO>;
  registerAccount(server: string, username: string, password: string): Promise<void>;
  loginPassword(server: string, username: string, password: string): Promise<SessionDTO>;
  /**
   * Begin an SSO/OIDC flow. The UI navigates the browser to `authorizeUrl`.
   * `idpId` (from `ServerInfoDTO.ssoIdentityProviders`) targets one identity
   * provider directly (the homeserver's `/login/sso/redirect/{idpId}`), so a
   * multi-IdP deployment can render one button per provider; omitted, the
   * homeserver shows its own picker.
   */
  loginSsoStart(server: string, idpId?: string): Promise<SsoFlowDTO>;
  /** Exchange the IdP callback for a session. */
  loginSsoComplete(state: string, code: string): Promise<SessionDTO>;
  logout(): Promise<void>;
  /** `null` when not signed in. Never throws on a missing session. */
  currentSession(): Promise<SessionDTO | null>;
  /**
   * Session-level E2EE status (is the crypto stack initialized?). Never throws;
   * resolves `{ available: false }` when signed out or before crypto init
   * completes. See {@link EncryptionStateDTO}.
   */
  getEncryptionState(): Promise<EncryptionStateDTO>;
  /**
   * Set up E2EE for a FRESH account (not yet cross-signed / no secret storage):
   * cross-signing, a passphrase-derived secret-storage default key, and a
   * server-side key backup.
   *
   * `passphrase` is REQUIRED and strength-enforced — an empty or too-weak
   * passphrase rejects `InvalidInput` before any crypto runs. The strength gate
   * IS the security control: 4S has no server-side guess limit, so a weak
   * passphrase is offline-brute-forceable from the homeserver blob. There is no
   * random-key path on this contract; the returned `recoveryKey` is the
   * passphrase-derived key's base58 escrow, surfaced exactly ONCE for the user to
   * keep (the "Advanced: recovery key" fallback), and never stored.
   *
   * Idempotent — if already set up, resolves with `{ recoveryKey: null }` and
   * changes nothing. Rejects `Unsupported` when crypto isn't available.
   * See {@link EncryptionBootstrapDTO}.
   */
  bootstrapEncryption(passphrase: string): Promise<EncryptionBootstrapDTO>;
  /**
   * ROTATE the recovery passphrase for an ALREADY-SET-UP account (existing-user
   * migration): re-encrypt the existing cross-signing + key-backup secrets to a
   * NEW passphrase-derived secret-storage default key. This supersedes the old
   * key WITHOUT resetting the key backup (its versions/history are preserved) —
   * never route rotation through `bootstrapEncryption`, whose fresh setup resets
   * key backup.
   *
   * `passphrase` is REQUIRED and strength-enforced (empty/weak → `InvalidInput`).
   * Because it REPLACES the default key, the user's PREVIOUS recovery key stops
   * working (both restore paths open only the current default key) — the caller
   * must warn them. Returns the NEW key's base58 escrow, once. Rejects
   * `Unsupported` when the account isn't set up yet (use `bootstrapEncryption`)
   * or crypto isn't available. See {@link EncryptionBootstrapDTO}.
   */
  changeRecoveryPassphrase(passphrase: string): Promise<EncryptionBootstrapDTO>;
  /**
   * Restore E2EE on this device from the user's recovery code (a genuinely new
   * device, or a session that can't bootstrap because the account is already set
   * up): unlocks secret storage, cross-signs this device, and restores the room-key
   * backup. Rejects `InvalidInput` for a malformed / wrong code, `Unsupported`
   * when crypto isn't available. See {@link EncryptionStateDTO.needsRecovery}.
   */
  restoreEncryption(recoveryKey: string): Promise<void>;
  /**
   * Lost-code reset is currently unsupported. The SDK's reset path deletes
   * server-side backup/secret-storage state before the app can complete UIA, so a
   * failed re-auth can be destructive. Implementations must reject `Unsupported`
   * before entering any destructive reset flow.
   */
  resetEncryption(password: string): Promise<EncryptionBootstrapDTO>;
  /**
   * The signed-in user's own sessions ("devices"), current session first, then
   * most-recently-seen first. Exactly one entry has `isCurrent: true`. Each
   * carries its cross-signing verdict — the own-device list is the honesty
   * surface for the send-to-all isolation default (M5 slice 6). Rejects
   * `NotAuthenticated` when signed out. See {@link OwnDeviceDTO}.
   */
  listOwnDevices(): Promise<OwnDeviceDTO[]>;
  /**
   * Sign out ANOTHER of the user's sessions (delete the device server-side;
   * its access token is invalidated and its E2EE identity retired). Requires
   * the account password — device deletion is guarded by user-interactive auth.
   * Rejects `InvalidInput` for the current device (use `logout`), an empty or
   * wrong password; `NotAuthenticated` when signed out.
   */
  signOutDevice(deviceId: string, password: string): Promise<void>;
  /**
   * Sign out ALL of the user's OTHER sessions in one step (bulk device deletion),
   * leaving only the current one — the practical fix for an account that has piled up
   * stale devices (clearing them one-by-one is miserable). Same UIA guard as
   * {@link signOutDevice}: the account password (or the SSO popup) satisfies the single
   * challenge for the whole batch. A no-op when there are no other devices. Rejects
   * `NotAuthenticated` when signed out; `InvalidInput` on an empty/wrong password.
   */
  signOutOtherDevices(password: string): Promise<void>;

  // ─── Rooms / Spaces / DMs ──────────────────────────────────────────────
  // These three are the user's OWN joined rooms/spaces/DMs — a fully-local,
  // complete list (the sync store holds them all). They are NOT paginated:
  // returning the whole array in one pass is O(n); a paginated read forced a
  // full corpus rebuild per page (O(n²) drain, re-fired on every message).
  // Genuinely server-windowed reads (search, directory, members) stay paginated.
  listSpaces(): Promise<SpaceDTO[]>;
  getSpaceTree(spaceId: string): Promise<SpaceTreeDTO>;
  /**
   * Create a new Space — an `m.space`-type room that organizes other rooms (a
   * sub-org container for the inprocessing flow). "private" is invite-only;
   * "public" gets an open join rule (on a real homeserver the space room may also
   * be directory-listed + get a best-effort hidden alias, like a public room).
   * Spaces are deliberately excluded from `searchPublicRooms` so a timeline-less
   * space can't be joined as a RoomView — in-app space discovery is a later
   * affordance. `invite` lists user ids to invite. Emits `room.updated` (a Space
   * is a room) so the space rail refreshes; returns the new `SpaceDTO`.
   */
  createSpace(input: CreateSpaceInput): Promise<SpaceDTO>;
  /**
   * Add a room as a child of a space (an `m.space.child` state event on the
   * space). `suggested` flags it for first-time joiners (the inprocessing
   * steer). Re-adding an existing child updates its `suggested` flag. Emits
   * `room.updated` on the space so its tree refreshes. Requires power to send
   * state in the space — a denied write rejects with `Forbidden`.
   */
  addRoomToSpace(spaceId: string, roomId: string, suggested: boolean): Promise<void>;
  /**
   * Remove a room from a space (tombstone its `m.space.child` — empty content).
   * Removing a room that isn't a child is a harmless no-op write. Emits
   * `room.updated` on the space. Requires power to send state in the space.
   */
  removeRoomFromSpace(spaceId: string, roomId: string): Promise<void>;
  /**
   * A space's direct child rooms with full metadata via the homeserver's
   * room-hierarchy API — including rooms the user has *not* joined, each
   * carrying its real name/topic/member-count plus `suggested` and `joined`
   * flags. Backs the member-side "rooms you can join" view (filter `!joined`).
   * Rejects `NotFound` if the id isn't a space.
   */
  getSpaceRooms(spaceId: string): Promise<SpaceRoomDTO[]>;
  listRooms(filter: RoomFilter): Promise<RoomDTO[]>;
  getRoom(roomId: string): Promise<RoomDetailDTO>;
  listDms(): Promise<RoomDTO[]>;
  createDm(userId: string): Promise<RoomDTO>;
  /**
   * Find people by display name or user id, for the suggestions shown while
   * typing into an invite or new-DM field. Matches the homeserver's user
   * directory (by default: people who share a room with the user, or are in a
   * public room) plus people already known locally. Never includes the
   * signed-in user. An empty or blank `term` returns `[]`. At most `limit`
   * results, best matches first.
   */
  searchUsers(term: string, limit: number): Promise<UserSearchResultDTO[]>;
  /**
   * Create a new room. "private" visibility makes it invite-only; "public" gives
   * it an open join rule, *requests* a public-directory listing (best-effort;
   * homeservers may restrict the directory), and may create a hidden unique
   * alias when possible (`PublicNew` → `#PublicNew-<suffix>:server`). `invite`
   * lists user ids to invite at creation. Emits `room.updated` and returns the
   * new room so the caller can navigate to it.
   */
  createRoom(input: CreateRoomInput): Promise<RoomDTO>;
  /**
   * Update a room's settings (any of name / topic / visibility). Only the
   * provided fields change. Also accepts a **space** id (a Space is a room) to
   * edit its name / description; the InMemory mock has no join rule for spaces,
   * so a visibility patch on a space is a no-op there. Requires sufficient power
   * level — the homeserver is the final authority, so a denied edit rejects with
   * `Forbidden`. Emits `room.updated` so open views refresh.
   *
   * Flipping `visibility` to "public" sets an open join rule, *requests* a
   * directory listing (best-effort; the homeserver may restrict it), and — when
   * the room has no canonical alias yet — best-effort mints a hidden unique one
   * (`#name-<suffix>:server`) so the room has a stable shareable handle even
   * where the directory is restricted. An existing alias is preserved.
   */
  updateRoom(roomId: string, patch: RoomSettingsPatch): Promise<void>;
  /**
   * Turn on end-to-end encryption for an EXISTING room (adds `m.room.encryption`).
   * ONE-WAY and IRREVERSIBLE — Matrix has no way to un-encrypt a room, which is
   * why this is a dedicated method rather than a `RoomSettingsPatch` boolean.
   * Rejects `InvalidInput` if the room is already encrypted, `NotFound` for an
   * unknown room, and translates a power-level refusal (`Forbidden`). The caller
   * should also confirm the user's own E2EE is set up (they'll need it to send).
   */
  enableRoomEncryption(roomId: string): Promise<void>;
  /**
   * Set a room's (or space's) avatar: upload `image` to the homeserver and point
   * `m.room.avatar` at it. Emits `room.updated`. Requires power to set room
   * avatar state — a denied write rejects with `Forbidden`.
   */
  setRoomAvatar(roomId: string, image: Blob): Promise<void>;
  /**
   * Set the signed-in user's profile avatar: upload `image` to the homeserver
   * and point the account profile (`avatar_url`) at it. Emits `session.state` so
   * the cached session refreshes. Rejects if not signed in.
   */
  setProfileAvatar(image: Blob): Promise<void>;
  /**
   * Set the signed-in user's display name. Trims input; rejects `InvalidInput` for an
   * empty name, `NotAuthenticated` when signed out. Updates the cached session on
   * success (emits `session.state`).
   */
  setDisplayName(name: string): Promise<void>;
  /**
   * Fetch media (by `mxc://` URI) as an in-memory `Blob`. The UI turns it into an
   * object URL for display, so media is never written to the browser's disk cache
   * (IL-4: nothing at rest in the browser). Rejects `NotFound` for unknown media.
   */
  resolveMedia(mxc: string): Promise<Blob>;
  /**
   * Upload `blob` as media and resolve to its `mxc://` uri.
   *
   * Distinct from `setRoomAvatar` / `setProfileAvatar`, which upload and then
   * point a specific state event at the result. Callers that write their own
   * event — board thumbnails — need the uri itself.
   */
  uploadMedia(blob: Blob): Promise<string>;
  /**
   * The signed-in user's GLOBAL account data event of `type`, or `null` when
   * none has ever been written. Per-user, cross-device, invisible to other
   * users — the home for personal state that should follow the account
   * (the board asset library's pointer lives here).
   *
   * `null` only for absence: a present-but-unreadable answer rejects, so a
   * caller cannot mistake an outage for "never set" and overwrite data it
   * simply failed to read.
   *
   * `expectedUserId` binds the READ the way it binds the write below: the
   * layer compares against the client it is about to read with, inside the
   * one operation, and refuses on mismatch — a caller-side session check
   * leaves a gap for a sign-out-and-back-in, and the read would hand one
   * account's caller another account's data.
   */
  getGlobalAccountData(
    type: string,
    expectedUserId?: string,
  ): Promise<Record<string, unknown> | null>;
  /**
   * Write the user's global account data event of `type`, replacing whole —
   * Matrix account data has no merge, so partial updates are read-modify-write
   * at the caller.
   *
   * `expectedUserId`, when given, binds the write to that account INSIDE the
   * one operation: each layer compares against the client it is about to
   * write with and refuses on mismatch. A caller-side check-then-write
   * cannot do this — a sign-out and re-login can land between its two calls,
   * and the write would cross accounts.
   */
  setGlobalAccountData(
    type: string,
    content: Record<string, unknown>,
    expectedUserId?: string,
  ): Promise<void>;
  /**
   * Search the homeserver's public room directory by free-text term (empty
   * term lists the directory). Returns rooms the user has not necessarily
   * joined — discovery results to join from.
   */
  searchPublicRooms(
    query: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<PublicRoomDTO>>;
  /**
   * Search the homeserver's public directory for **spaces** (`room_type:
   * m.space`) by free-text term — the counterpart to `searchPublicRooms`, which
   * deliberately excludes spaces. Returns spaces to discover and join (joining a
   * result selects it in the rail rather than opening a timeline). Shares the
   * `PublicRoomDTO` shape (a space is a room on the wire).
   */
  searchPublicSpaces(
    query: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<PublicRoomDTO>>;
  joinRoom(idOrAlias: string): Promise<RoomDTO>;
  leaveRoom(roomId: string): Promise<void>;
  /**
   * Pending room invites the current user has received but not yet accepted.
   * Returned in full (the set is small and bounded), newest first. Accept an
   * invite with `joinRoom(roomId)` and decline it with `leaveRoom(roomId)` —
   * both emit the usual `room.updated` / `room.removed` so the invite drops out
   * of this list. DM invites may be auto-accepted by the data layer and never
   * surface here.
   */
  listInvites(): Promise<RoomInviteDTO[]>;

  // ─── Timeline / Messages ───────────────────────────────────────────────
  /** Page backward from `before` (an event id); `null` = page from the tip. */
  getTimeline(roomId: string, before: string | null, limit: number): Promise<TimelineDTO>;
  /**
   * Optimistic send. Returns an `EventDTO` with `status: "pending"`; the data
   * layer later emits `timeline.event` with the canonical event id and
   * `status: "sent"` (or `"failed"`) carrying the same `txnId` so the central
   * router can reconcile in place.
   */
  sendMessage(roomId: string, content: SendContentDTO, txnId: string): Promise<EventDTO>;
  /**
   * Resend a failed outbound message (same content, identified by its `txnId`).
   * The data layer re-queues the existing local echo; the usual `timeline.event`
   * stream carries it back to `pending` and then `sent`. Rejects `NotFound` if
   * no unsent echo with that `txnId` exists.
   */
  resendMessage(roomId: string, txnId: string): Promise<void>;
  /**
   * Discard a failed/unsent outbound message (by `txnId`), removing its local
   * echo from the timeline. Rejects `NotFound` if no unsent echo matches.
   */
  cancelMessage(roomId: string, txnId: string): Promise<void>;
  // These take `roomId` explicitly (rather than resolving it from `eventId`) so
  // the data layer can address the room directly instead of scanning every room
  // to find which one holds the event. The caller always has the room in scope
  // (the message DTO carries `roomId`), so threading it through is free.
  editMessage(roomId: string, eventId: string, content: SendContentDTO): Promise<EventDTO>;
  redactMessage(roomId: string, eventId: string, reason: string | null): Promise<void>;
  addReaction(roomId: string, eventId: string, emoji: string): Promise<void>;
  removeReaction(roomId: string, eventId: string, emoji: string): Promise<void>;
  /**
   * Send a read receipt for `eventId`. `receiptType` defaults to `"read"`
   * (the public `m.read` receipt); `"read.private"` posts `m.read.private`
   * instead — same local unread-clearing effect, without publishing the read
   * position to the room.
   */
  markRead(
    roomId: string,
    eventId: string,
    options?: { receiptType?: "read" | "read.private" },
  ): Promise<void>;
  /**
   * The event id the current user has read up to in the room (their persisted
   * read receipt), or null if none. Read fresh at room entry to baseline the
   * "catch up on what you missed" affordance — deliberately not part of the
   * timeline page, whose cache is long-lived.
   */
  getReadMarker(roomId: string): Promise<string | null>;

  // ─── Ephemera ──────────────────────────────────────────────────────────
  /**
   * The room's current typing state (Matrix `m.typing`), REPLACE semantics —
   * the returned `userIds` is the full set currently typing, not a delta.
   * Live changes arrive as `typing.changed` events carrying the same pair.
   */
  getTyping(roomId: string): Promise<TypingDTO>;
  /**
   * Publish (or withdraw) the current user's typing notice in a room. The
   * notice is sent with a 30s timeout (spec re-send guidance); callers
   * re-send while the user keeps typing and send `false` when they stop.
   */
  setTyping(roomId: string, typing: boolean): Promise<void>;

  // ─── Search ────────────────────────────────────────────────────────────
  search(query: SearchQueryDTO, cursor: string | null, limit: number): Promise<Page<SearchHitDTO>>;

  // ─── Admin ─────────────────────────────────────────────────────────────
  listMembers(roomId: string, cursor: string | null, limit: number): Promise<Page<MemberDTO>>;
  /** Members currently banned from the room (so an admin can unban them). */
  listBannedMembers(roomId: string, cursor: string | null, limit: number): Promise<Page<MemberDTO>>;
  getPowerLevels(roomId: string): Promise<PowerLevelsDTO>;
  setPowerLevel(roomId: string, userId: string, level: number): Promise<void>;
  /**
   * Set the level required to invite into this room — Matrix's
   * `m.room.power_levels.invite`, which the homeserver enforces for every
   * client. Deliberately the SPEC field rather than a private setting: an
   * app-owned "who can invite" flag would be advisory, and any other Matrix
   * client would ignore it.
   *
   * Merges into the existing `m.room.power_levels` rather than replacing it —
   * clobbering that event would break moderation for the whole room (same
   * discipline as `enableBoards`).
   *
   * Requires the power to send `m.room.power_levels` AND both the current and
   * new `invite` values within the caller's own level (the room-version
   * authorization rules); a rejected write surfaces as `Forbidden`. Emits
   * `room.updated` with `changed: "permissions"` so gated affordances
   * re-evaluate on the write, not a sync round-trip later.
   */
  setInvitePowerLevel(roomId: string, level: number): Promise<void>;

  // ─── Boards ────────────────────────────────────────────────────────────
  /** Board catalogue entries for a room, from `us.teambespin.chat.board` state. */
  listBoardEvents(roomId: string): Promise<BoardStateEventDTO[]>;
  /**
   * Create or replace one board's catalogue entry. Requires the room opt-in.
   * Emits `room.updated` without `changed` — the structural signal the board
   * list refreshes on. An adapter that writes state silently leaves every open
   * client stale.
   */
  putBoardEvent(roomId: string, boardId: string, content: BoardEventContentDTO): Promise<void>;

  // ─── Workspace (CryptPad) documents ────────────────────────────────────────
  /**
   * Every workspace document this account can see: the ones it owns, plus every
   * one an ACL row actually grants it. NOT room-scoped — a document is a
   * user-owned object, so this is the "everything in one place" listing.
   */
  listWorkspaceDocs(): Promise<WorkspaceDocDTO[]>;
  /**
   * Documents shared into one room — the room's own view of the same corpus.
   * A document may be shared into several rooms and appear in each.
   */
  listWorkspaceDocsForRoom(roomId: string): Promise<WorkspaceDocDTO[]>;
  /**
   * Create a document owned by this account. `sessionKey` is CryptPad's
   * collaborative session key from the Integration API's `onNewKey`; the gateway
   * holds it encrypted at rest and releases it only to an authorised caller.
   */
  createWorkspaceDoc(
    kind: WorkspaceDocKind,
    title: string,
    sessionKey: string,
  ): Promise<WorkspaceDocDTO>;
  /**
   * Open a document: its bytes, its session key, and the capability THIS caller
   * has. Authorised fresh on every call — a cached grade must never release a key.
   * `shareToken` admits a caller holding a link share; it travels in a header, never
   * a URL. Rejects `Forbidden` when no ACL row matches, and a RETRYABLE error when
   * authorization could not be determined (which is never a denial).
   */
  openWorkspaceDoc(docId: string, shareToken?: string): Promise<WorkspaceDocContentDTO>;
  /**
   * Write a document back (CryptPad's `onSave`). Re-authorises `edit` on EVERY
   * write, so a client whose grant was revoked cannot keep saving from a live
   * editing session.
   */
  saveWorkspaceDoc(docId: string, content: Uint8Array, shareToken?: string): Promise<void>;
  /**
   * Adopt the session key CryptPad generated (`onNewKey`), converging if another
   * client got there first. `previous` is the key this client believed was in
   * force (`null` for "none yet"); the RETURNED key is the one now in force and is
   * what the caller must use. Requires `edit` — setting the key is a write.
   */
  setWorkspaceSessionKey(docId: string, key: string, previous: string | null): Promise<string>;
  /** Rename a document. Owner only — an `edit` grant is permission over content, not identity. */
  renameWorkspaceDoc(docId: string, title: string): Promise<void>;
  /** Archive (or restore) a document. Owner only. */
  setWorkspaceDocLifecycle(docId: string, lifecycle: "active" | "archived"): Promise<void>;
  /** The document's ACL. Owner only. */
  listWorkspaceAcl(docId: string): Promise<WorkspaceAclEntryDTO[]>;
  /**
   * Share a document with a principal. Owner only — an `edit` grant does not let a
   * grantee re-share. A `link` grant returns its share token ONCE; only the hash is
   * stored, so it can never be recovered afterwards.
   */
  grantWorkspaceAccess(
    docId: string,
    principal: WorkspacePrincipalDTO,
    capability: WorkspaceCapability,
  ): Promise<WorkspaceGrantResultDTO>;
  /** Remove a principal's access. Owner only. Takes effect on the next request. */
  revokeWorkspaceAccess(docId: string, principal: WorkspacePrincipalDTO): Promise<void>;
  /**
   * Whether this room is PROVISIONED for boards at `level`.
   *
   * Both board event types — the catalogue entry and the thumbnail — must
   * require exactly `level`. Checking only one leaves the other at
   * `state_default`, so a user who can create a board cannot thumbnail it.
   *
   * `level` is the deployment's edit threshold, not a room detail: Matrix
   * enforces power levels, and a read-mostly deployment that only withheld
   * `edit` in its own UI would still let another Matrix client write board
   * state. The policy has to reach the room.
   *
   * The adapter owns the Matrix arithmetic — an event type absent from `events`
   * requires `state_default`, not zero — because "is this room provisioned?"
   * spans several event types plus the ceremony overrides, and a caller
   * reassembling that gets it subtly wrong. (`PowerLevelsDTO` does carry
   * `state_default`, so a single-event gate can use `levelFor`; this one is not
   * a single-event gate.)
   *
   * Rejects with `NotFound` for an unknown room, matching `getPowerLevels`:
   * "unknown room" and "not opted in" are different answers and must not
   * collapse into one `false`.
   */
  boardsEnabled(roomId: string, level: number, managerLevel?: number): Promise<boolean>;
  /**
   * Provision BOTH board event types at `level`, plus the ceremony overrides
   * — the retro's ballot event writable by every participant, its session
   * record at `managerLevel` (the deployment's manager threshold, defaulting
   * to `DEFAULT_BOARD_CAPABILITY_CONFIG.managerPowerLevel`). One act, because
   * enabling is the only moment with the authority to rewrite power levels;
   * a facilitator later holds board-manage rights, not power over
   * `m.room.power_levels`. `boardsEnabled` judges the room against the same
   * thresholds, which is what re-offers this action to rooms provisioned by
   * releases predating ceremonies.
   *
   * Merges into the existing `m.room.power_levels` rather than replacing it —
   * clobbering that event would break moderation for the whole room.
   */
  enableBoards(roomId: string, level: number, managerLevel?: number): Promise<void>;
  /**
   * Whether the current user could actually perform `enableBoards` here.
   *
   * Adapter-side for the same reason as `boardsEnabled`: the answer depends on
   * the current value of EVERY board and ceremony entry, not just on whether
   * this user may send `m.room.power_levels`. (That single question is
   * answerable client-side — `levelFor` reads the DTO's `state_default` — which
   * is what the invite-policy gate in `lib/rbac.ts` does; enabling boards is
   * the multi-entry case that is not.)
   *
   * Rejects with `NotFound` for an unknown room, like its neighbours.
   */
  canEnableBoards(roomId: string, level: number, managerLevel?: number): Promise<boolean>;
  /**
   * The membership state a room records for ONE user — the `m.room.member`
   * string ("join" | "invite" | "leave" | "ban" | "knock"), passed through as
   * the room recorded it — or `null` when the room holds no membership event
   * for that user. Any user, not just the current one: the boards UI asks this
   * about the deployment's board-service account, to offer a re-provisioning
   * action exactly when that account is missing from the room.
   *
   * One user's membership, deliberately not a member-list page: finding one
   * account through `listMembers` means fetching hundreds of members per room
   * per render to answer a yes/no question about a single user id.
   *
   * Rejects with `NotFound` for an unknown room, matching `boardsEnabled` and
   * `getPowerLevels`: "unknown room" and "no membership recorded" are
   * different answers and must not collapse into one `null`.
   */
  getMembership(roomId: string, userId: string): Promise<string | null>;
  /**
   * A short-lived credential for opening this board's sync socket.
   *
   * Adapter-side because the credential it is minted FROM differs per platform,
   * and one of those must not leave the platform. The web layer holds the access
   * token already; the desktop build keeps it in Rust precisely so the web bundle
   * cannot reach it, and passing it out to mint a ticket would spend that property
   * to save duplicating twenty lines. So the Tauri layer mints through a command,
   * and the token stays where it is.
   *
   * Returns an OPAQUE string. It travels as a WebSocket subprotocol and nothing in
   * the app parses it: the relay signed it, the relay reads it.
   *
   * Rejects rather than returning null when the board cannot be opened. The mint is
   * the first authorisation point — a user learns they cannot open a board from
   * this rejection, rather than from a socket that closes during the handshake,
   * which every layer in between is free to render as a network error.
   *
   * Called AGAIN on every reconnect. A ticket is single-use and expires in seconds,
   * so nothing may cache one.
   */
  boardSyncTicket(boardId: string): Promise<string>;
  /**
   * Mint a DESIGN board's ticket from the design gateway, the way
   * {@link boardSyncTicket} mints a jam board's from the relay: adapter-side, so
   * the platform's Matrix credential (which the gateway authenticates) stays
   * where it lives — the web layer holds the access token, the desktop build
   * keeps it in Rust and mints through a command.
   *
   * Returns the gateway's answer whole: the opaque `ticket` the editor presents
   * on every request, its `expiresAt` (so the caller renews rather than re-mints
   * per request), and the server-derived `target` — the file, page, and team the
   * editor mounts, none of which the client may choose. Rejects rather than
   * returning null when the board cannot be opened: the mint is the first
   * authorisation point.
   */
  designTicket(boardId: string): Promise<DesignTicket>;
  /**
   * Establish a git-forge (Forgejo) session against the pinned, CROSS-ORIGIN forge
   * origin. The platform's Matrix credential proves who the caller is to the forge
   * gateway, which sets a short-lived, HttpOnly ticket cookie on the FORGE origin
   * that the embedded forge then carries. `forgeOrigin` is the caller's ALREADY
   * VALIDATED forge origin (see resolveForgeOrigin) — the mint is the one place a
   * credentialed cross-origin request is made. Global "all git" view, so no board
   * id. Web-only; the desktop build has no embedded forge and refuses `Unsupported`.
   */
  forgeSession(forgeOrigin: string): Promise<ForgeSession>;
  /**
   * Where this platform's board sync socket connects, or `null` for "derive it
   * from the page" — the same-origin `/jam-sync` path the deployment
   * reverse-proxies, which is the web answer. Adapter-side for the same reason
   * the ticket is: the desktop build's page origin is the shell, not the
   * deployment, so it must ask its own process (which reads the environment)
   * rather than the URL bar. Never carries a credential — the ticket does.
   */
  boardSyncUrl(): Promise<string | null>;
  /** Thumbnails, in their own state events so a capture cannot undo a rename. */
  /**
   * Board comments this layer holds for a room, oldest first.
   *
   * Timeline events, so unlike the catalogue there is no per-board key to read:
   * the whole room's comments come back and the caller filters. Malformed
   * events are dropped rather than surfaced — anyone in the room may send one.
   *
   * A WINDOW, not necessarily the room's whole history: reaching the start of
   * an encrypted room's comments means walking every message it ever held,
   * because the server cannot filter them. `complete` says which this is.
   */
  listBoardComments(roomId: string): Promise<BoardCommentHistoryDTO>;
  /**
   * Extends that window one step further back, and returns the whole of it.
   *
   * Idempotent once the start is reached: a caller that keeps asking gets the
   * same answer rather than an error, because "there is nothing older" is the
   * answer. Returns everything held rather than the new part alone, so the
   * caller never has to merge two windows itself.
   */
  loadOlderBoardComments(roomId: string): Promise<BoardCommentHistoryDTO>;
  /**
   * Sends one board comment and resolves to the event id Matrix assigned it.
   *
   * The id is what threads a reply and what a resolution points at, so it must
   * come back from the server rather than being minted here.
   */
  sendBoardComment(roomId: string, content: BoardCommentContentDTO): Promise<string>;
  listBoardThumbnails(roomId: string): Promise<BoardThumbnailEventDTO[]>;
  /**
   * Record one board's thumbnail. Replaces only the thumbnail event, so a
   * concurrent rename or archive of the catalogue entry survives it.
   */
  putBoardThumbnail(
    roomId: string,
    boardId: string,
    content: BoardThumbnailContentDTO,
  ): Promise<void>;
  /**
   * Invite a user to a room or space (`m.room.member` invite). Bare localparts
   * are qualified to the home domain. Emits `room.updated` so the member list
   * refreshes. Requires invite power — a denied invite rejects with `Forbidden`;
   * a blank user id rejects with `InvalidInput`.
   */
  inviteUser(roomId: string, userId: string): Promise<void>;
  kickMember(roomId: string, userId: string, reason: string | null): Promise<void>;
  banMember(roomId: string, userId: string, reason: string | null): Promise<void>;
  unbanMember(roomId: string, userId: string): Promise<void>;
  redactEvent(roomId: string, eventId: string, reason: string | null): Promise<void>;
  /**
   * Local audit log entries the current user has read access to. The active
   * data layer filters before returning; remote SIEM access is controlled
   * server-side.
   */
  getAuditLog(
    roomId: string | null,
    cursor: string | null,
    limit: number,
  ): Promise<Page<AuditEntryDTO>>;

  // ─── Server admin (Synapse Admin API; model A: the user's OWN token) ────
  /**
   * Whether the signed-in account can use the server-admin surface. A PROBE,
   * not a permission grant: the homeserver is the authority (every admin call
   * is authorized server-side); this only gates whether the UI shows the
   * section. Never throws — `false` when signed out, not a server admin, or
   * the server lacks/refuses the Admin API.
   */
  isServerAdmin(): Promise<boolean>;
  /**
   * All accounts on the homeserver (server admins only). Rejects
   * `NotAuthenticated` signed out and `Forbidden` for non-admins — the
   * homeserver decides, not the client. See {@link AdminUserDTO}.
   */
  listUsers(cursor: string | null, limit: number): Promise<Page<AdminUserDTO>>;
  /**
   * Deactivate an account server-side (server admins only). DESTRUCTIVE — the
   * account is signed out everywhere and can no longer log in — so callers
   * must confirm first. Rejects `InvalidInput` for the caller's OWN account
   * (self-deactivation from an admin console is a foot-gun; use account
   * settings), `Forbidden` for non-admins.
   */
  deactivateUser(userId: string): Promise<void>;
  /**
   * Set a new password for an account (server admins only), logging out its
   * other sessions. Rejects `InvalidInput` for an empty password, `Forbidden`
   * for non-admins.
   */
  resetUserPassword(userId: string, newPassword: string): Promise<void>;
  /**
   * Create a NEW account (server admins only). `localpart` is the bare name
   * (qualified to the home domain); rejects `InvalidInput` for an empty or
   * malformed localpart, an empty password, or an ALREADY-EXISTING account —
   * the underlying admin endpoint is an upsert, and silently modifying an
   * existing user from a "create" surface would be a foot-gun. Rejects
   * `Forbidden` for non-admins. Returns the created account.
   */
  createUser(localpart: string, password: string, displayName?: string): Promise<AdminUserDTO>;
  /**
   * Update an account's server-admin flag and/or profile (server admins only) —
   * the Synapse Admin API v2 user PUT. Only the fields present in `patch` change;
   * a profile field is cleared with `""` (`displayName: ""` / `avatarUrl: ""`).
   * Rejects `InvalidInput` when changing your OWN admin flag (a self-lockout
   * foot-gun — have another admin do it) or when `patch` is empty, `Forbidden`
   * for non-admins.
   */
  updateAdminUser(userId: string, patch: AdminUserUpdate): Promise<void>;
  /**
   * Every room on the homeserver (server admins only) — org-wide oversight,
   * including rooms the admin has not joined. Rejects `NotAuthenticated`
   * signed out, `Forbidden` for non-admins. See {@link AdminRoomDTO}.
   */
  listAllRooms(cursor: string | null, limit: number): Promise<Page<AdminRoomDTO>>;
  /**
   * Destroy a room server-side (server admins only): every local member is
   * removed and the room's history is purged from the server. DESTRUCTIVE and
   * irreversible — callers must confirm first. Rejects `Forbidden` for
   * non-admins, `NotFound` for an unknown room.
   */
  destroyRoom(roomId: string): Promise<void>;

  // ─── Push ──────────────────────────────────────────────────────────────
  /**
   * Acquire the platform transport (APNS / FCM on Tauri, Web Push on browsers)
   * and register with the configured Sygnal gateway. The UI never sees a
   * push token.
   */
  enablePush(): Promise<PushStatusDTO>;
  disablePush(): Promise<void>;
  pushStatus(): Promise<PushStatusDTO>;

  // ─── Runtime introspection ─────────────────────────────────────────────
  capabilities(): Capabilities;

  // ─── Event subscriptions ───────────────────────────────────────────────
  /**
   * Subscribe to a `DataLayerEvent` by its `type` discriminator. Returns an
   * `Unsubscribe` that detaches the handler.
   *
   * Components never subscribe directly; the central event router in
   * `src/lib/query.ts` is the sole subscriber, and it translates events into
   * TanStack Query cache mutations.
   */
  subscribe<T extends DataLayerEvent["type"]>(
    event: T,
    handler: (e: EventByType<T>) => void,
  ): Unsubscribe;
}
