/* eslint-disable @typescript-eslint/require-await
   -- This mock is intentionally async-everywhere so synchronous validation
   -- throws (NotAuthenticated, NotFound, InvalidInput, Forbidden) become
   -- Promise rejections rather than escaping past the MatrixDataLayer
   -- contract. The require-await rule does not add safety here.
*/

import { scopeOf } from "@chat/contracts/boards/identity";
import type {
  Capabilities,
  DesignTicket,
  ForgeSession,
  MatrixDataLayer,
  Unsubscribe,
} from "@chat/contracts/data-layer";
import type { AuditEntryDTO } from "@chat/contracts/audit";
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
  BoardThumbnailContentDTO,
  BoardCommentContentDTO,
  BoardCommentEventDTO,
  BoardCommentHistoryDTO,
  BoardThumbnailEventDTO,
  WorkspaceDocDTO,
  WorkspaceDocKind,
  WorkspaceDocContentDTO,
  WorkspaceAclEntryDTO,
  WorkspacePrincipalDTO,
  WorkspaceCapability,
  WorkspaceGrantResultDTO,
} from "@chat/contracts/dtos/rooms";
import {
  BOARD_EVENT_TYPES,
  ceremonyPowerLevelOverrides,
  isValidBoardId,
  boardCommentWire,
  parseBoardCommentContent,
  parseBoardEventContent,
  parseBoardThumbnailContent,
} from "@chat/contracts/boards/parse";
import { DEFAULT_BOARD_CAPABILITY_CONFIG } from "@chat/contracts/boards/capability";
import type { SearchHitDTO, SearchQueryDTO } from "@chat/contracts/dtos/search";
import type {
  CreateSpaceInput,
  SpaceDTO,
  SpaceRoomDTO,
  SpaceTreeDTO,
} from "@chat/contracts/dtos/spaces";
import { LANDING_CHANNEL_NAME } from "@chat/contracts/dtos/spaces";
import type { EventDTO, SendContentDTO, TimelineDTO } from "@chat/contracts/dtos/timeline";
import type { TypingDTO } from "@chat/contracts/dtos/typing";
import { DataLayerError } from "./errors";
import { DataLayerEmitter } from "./event-emitter";
import { paginate as paginatePage } from "./pagination";
import { parseSearchQuery, type SearchQueryAST } from "@chat/contracts/search/query-parser";
import {
  isEmptyQuery,
  matchesFilters,
  matchesText,
  roomMatchesRef,
  searchNeedle,
} from "@chat/contracts/search/matcher";
import { fuzzyMatchesText } from "@chat/contracts/search/fuzzy";
import {
  domainOf,
  localpartOf,
  qualifyRoomQuery,
  qualifyUserId,
  roomAliasLocalpartFromName,
} from "../lib/matrix-ids";
import { canManageSpace, roleForLevel } from "../lib/rbac";
import { isEncryptionReadyForRoom } from "../lib/encryption";
import { passphraseStrength } from "../lib/passphrase-strength";

/**
 * State the mock can be seeded with at construction or via `seed()`.
 * All keys are optional; omitted keys leave the mock's existing state alone.
 */
export interface InMemoryDataLayerSeed {
  session?: SessionDTO | null;
  rooms?: RoomDetailDTO[];
  /** Pending invites surfaced by listInvites (accepted via joinRoom). */
  invites?: RoomInviteDTO[];
  timelines?: Record<string, EventDTO[]>;
  members?: Record<string, SeededMember[]>;
  powerLevels?: Record<string, PowerLevelsDTO>;
  /**
   * Raw `state_default` per room, which `PowerLevelsDTO` omits by design. Seed
   * it to model a room that raised the bar for sending state; defaults to 50.
   */
  stateDefaults?: Record<string, number>;
  // canManage is optional in seeds (defaults from the seeded power-levels entry,
  // else false) so existing fixtures don't have to specify it.
  spaces?: (Omit<SpaceDTO, "canManage"> & { canManage?: boolean })[];
  spaceChildren?: Record<string, SpaceTreeDTO["children"]>;
  /** Public room directory entries searchPublicRooms filters over. */
  publicRooms?: PublicRoomDTO[];
  /** Public space directory entries searchPublicSpaces filters over. */
  publicSpaces?: PublicRoomDTO[];
  /**
   * What the board sync service answers, per board.
   *
   * Modelled rather than always granting: refusal and outage are states the app's
   * own tests need, and a fake that only ever succeeds pushes every failure path
   * onto the two real adapters — which is how they came to disagree about which
   * failures a caller may retry.
   *
   * `"*"` answers for any board without its own entry. The real relay is reached
   * per REQUEST, not per board, so a per-board-only fake cannot express "the
   * service is down" — and a test staging an outage would silently get a success
   * for any id it had not listed, including a malformed one.
   */
  boardSyncOutcomes?: Record<string, "granted" | "refused" | "deleted" | "unavailable">;
  serverInfo?: ServerInfoDTO;
  pushStatus?: PushStatusDTO;
  auditLog?: AuditEntryDTO[];
  capabilities?: Partial<Capabilities>;
  /**
   * Session E2EE status the dev/test layer reports (no real crypto engine here).
   * Lets UI slices be developed against the in-memory layer. Defaults to all off.
   */
  encryption?: Partial<EncryptionStateDTO>;
  /**
   * The account's OTHER sessions surfaced by listOwnDevices (the current one is
   * derived from `session`). Replaces the existing list when provided.
   */
  devices?: SeededOwnDevice[];
  /** Whether the signed-in account is a SERVER admin (gates the admin surface). */
  serverAdmin?: boolean;
  /** Accounts served by listUsers (server-admin surface). Replaces the list. */
  adminUsers?: AdminUserDTO[];
  /** Rooms served by listAllRooms (server-admin oversight). Replaces the list. */
  adminRooms?: AdminRoomDTO[];
}

/**
 * A member entry, optionally carrying the membership state `getMembership`
 * reports for that user. Kept OFF `MemberDTO` itself: the members map models
 * the joined list `listMembers` pages, and storing the extra field on the
 * listed entries would hand callers a property no real adapter returns.
 * Defaults to "join" — presence in the joined list IS a join record.
 */
export type SeededMember = MemberDTO & { membership?: string };

/** A non-current session seeded into the own-devices list. */
export interface SeededOwnDevice {
  deviceId: string;
  displayName?: string;
  lastSeenTs?: number;
  lastSeenIp?: string;
  /** Cross-signing verdict the underlying stack would report. Defaults false. */
  verified?: boolean | null;
}

const DEFAULT_CAPABILITIES: Capabilities = {
  tantivySearch: false,
  nativePush: false,
  backgroundSync: false,
  fileSystemStorage: false,
  typing: true,
};

/**
 * A hidden unique alias (`#name-<suffix>:domain`) for a public room, or
 * undefined when the name yields no safe localpart. Mirrors the Web layer's
 * `room_alias_name`; shared by createRoom and updateRoom so the slug/domain
 * rule lives in one place.
 */
function mintHiddenAlias(name: string, userId: string): string | undefined {
  const localpart = roomAliasLocalpartFromName(name);
  return localpart !== undefined ? `#${localpart}:${domainOf(userId)}` : undefined;
}

/**
 * A fully type-safe in-memory implementation of `MatrixDataLayer`.
 *
 * Used as:
 *   - A development-mode runtime placeholder before `TauriDataLayer` and
 *     `WebDataLayer` land (mounted by `src/main.tsx` so the app boots and the
 *     UI is callable end-to-end).
 *   - The test seam for hooks and components (renderWithProviders wires it
 *     in by default).
 *   - The first implementation the contract test suite runs against.
 *
 * Lives in `src/data/` (not `src/test-utils/`) because production code mounts
 * it; depending on a test-only module from production was an architectural
 * smell caught in review.
 *
 * Not for production-deployment use against a real homeserver. State is plain
 * Maps; pagination is naive offset-based. Every promise-returning
 * `MatrixDataLayer` method is async so validation throws become rejections —
 * the contract guarantees a Promise, never a synchronous throw. The two
 * synchronous methods on the contract (`capabilities()` and `subscribe()`)
 * stay synchronous because their return types are not Promises.
 *
 * Test helpers (`seed`, `simulate`) are not part of the `MatrixDataLayer`
 * contract; tests reach them via the `TestHarness` in the contract suite, not
 * by casting the layer back to the concrete class.
 */
/**
 * The room-state event type the board catalogue lives in, and Matrix's default
 * power level for sending state. Both are duplicated in the web and Tauri
 * layers rather than shared, because each adapter owns its own Matrix
 * arithmetic — see `boardsEnabled` in the contract.
 */
const POWER_LEVELS_EVENT = "m.room.power_levels";

/**
 * Explicit lookup that admits `undefined`.
 *
 * This project does not set `noUncheckedIndexedAccess`, so `events[type]` types
 * as `number` even when the key is absent — which makes a `??` fallback look
 * like dead code to lint while being load-bearing at runtime.
 */
const levelEntry = (events: Record<string, number>, type: string): number | undefined =>
  Object.hasOwn(events, type) ? events[type] : undefined;

/** The ceremony entries `enableBoards` writes and `boardsEnabled` expects. */
const ceremonyOverrides = (managerLevel: number | undefined): Readonly<Record<string, number>> =>
  ceremonyPowerLevelOverrides(managerLevel ?? DEFAULT_BOARD_CAPABILITY_CONFIG.managerPowerLevel);

export class InMemoryDataLayer implements MatrixDataLayer {
  private session: SessionDTO | null = null;
  /** CSRF `state` for an in-flight SSO sign-in (set by loginSsoStart). */
  private pendingSsoState: string | null = null;
  private readonly registeredAccounts = new Set<string>();
  private serverInfo: ServerInfoDTO = {
    url: "https://matrix.org",
    supportsPassword: true,
    // TRUE because this layer really implements loginSsoStart/Complete — and the auth UI now GATES
    // its SSO button on discovered support, so a false default would hide the button it can serve.
    supportsSso: true,
    supportsSlidingSync: true,
    ssoIdentityProviders: [],
  };
  private rooms = new Map<string, RoomDetailDTO>();
  /** roomId → boardId → entry, mirroring `us.teambespin.chat.board` room state. */
  private boardEvents = new Map<string, Map<string, BoardEventContentDTO>>();
  /**
   * Raw `state_default` per room, as a SEEDING convenience — it is folded into
   * the stored `PowerLevelsDTO.stateDefault` when the seed is applied, so the
   * DTO stays the single source and no read can disagree with it.
   */
  private stateDefaults = new Map<string, number>();
  /** @see InMemoryDataLayerSeed.boardSyncOutcomes */
  private boardSyncOutcomes = new Map<string, "granted" | "refused" | "deleted" | "unavailable">();
  /** roomId → boardId → thumbnail, mirroring the separate state event. */
  private boardThumbnails = new Map<string, Map<string, BoardThumbnailContentDTO>>();
  // roomId -> padId -> latest content. Models the newest-per-padId view the real
  // adapter derives from the encrypted timeline.
  private workspaceDocs = new Map<string, WorkspaceDocDTO>();
  private workspaceAcl = new Map<string, WorkspaceAclEntryDTO[]>();
  private workspaceContent = new Map<string, Uint8Array>();
  private workspaceKeys = new Map<string, string>();
  /** Test seam: which IdP groups a user holds, for `idp-group` rows. */
  private workspaceGroups = new Map<string, string[]>();
  /** Room id → pending invite, surfaced by listInvites until accepted/declined. */
  private invites = new Map<string, RoomInviteDTO>();
  private timelines = new Map<string, EventDTO[]>();
  private members = new Map<string, MemberDTO[]>();
  /**
   * Room id → user id → explicitly seeded membership state. Only entries whose
   * seed carried one live here; a member in the joined list without one reads
   * as "join" (see getMembership). Separate from `members` so the extra field
   * never leaks into what listMembers hands out.
   */
  private memberships = new Map<string, Map<string, string>>();
  private powerLevels = new Map<string, PowerLevelsDTO>();
  private spaces = new Map<string, SpaceDTO>();
  private spaceChildren = new Map<string, SpaceTreeDTO["children"]>();
  /** Space id → join rule, so a space's visibility round-trips (getRoom/updateRoom). */
  private spaceJoinRules = new Map<string, "public" | "invite">();
  /** Fake media store: mxc → Blob, set by setRoomAvatar, read by resolveMedia. */
  private media = new Map<string, Blob>();
  /** Global account data by event type — personal, cross-'device' state. */
  private readonly accountData = new Map<string, Record<string, unknown>>();
  /** Room id → board comments, oldest first. */
  private boardComments = new Map<string, BoardCommentEventDTO[]>();
  /** Doubles as the comment id counter and its monotonic timestamp. */
  private commentSeq = 0;
  private auditLog: AuditEntryDTO[] = [];
  private pushState: PushStatusDTO = { enabled: false, platform: "web" };
  private caps: Capabilities = DEFAULT_CAPABILITIES;
  private readonly events = new DataLayerEmitter();
  /** Partner user id → DM room id, so createDm reuses an existing DM. */
  private dmsByUser = new Map<string, string>();
  /** Public room directory entries searchPublicRooms filters over. */
  private directory: PublicRoomDTO[] = [];
  private spaceDirectory: PublicRoomDTO[] = [];
  /** Room id → banned members, surfaced by listBannedMembers. */
  private bannedByRoom = new Map<string, MemberDTO[]>();
  /** Room id → event id the user has read up to (set by markRead). */
  private readUpTo = new Map<string, string>();
  /** markRead call log (test-observable): room, event, and the receipt kind sent. */
  public readonly receiptCalls: {
    roomId: string;
    eventId: string;
    receiptType: "read" | "read.private";
  }[] = [];
  /** setTyping call log (test-observable), in call order. */
  public readonly typingCalls: { roomId: string; typing: boolean }[] = [];
  /** Room id → typing state last observed (set by simulateTyping). */
  private typingByRoom = new Map<string, TypingDTO>();
  /** Reported by getEncryptionState. No real crypto here — see the seed field. */
  private encryptionState: EncryptionStateDTO = {
    available: false,
    crossSigningReady: false,
    keyBackupEnabled: false,
    needsRecovery: false,
  };
  /**
   * The current (fake) base58 escrow key minted by the last bootstrap/rotation,
   * or null before any setup. Tracked so a rotation can supersede it.
   */
  private currentEscrowKey: string | null = null;
  /**
   * Recovery keys retired by a `changeRecoveryPassphrase` rotation. The product
   * rule (Codex P1 #3): after a rotation, restore opens ONLY the current default
   * key, so a prior key can no longer restore — modeled here by rejecting it.
   */
  private readonly supersededRecoveryKeys = new Set<string>();
  /** Monotonic counter so each fake rotation mints a DISTINCT escrow key. */
  private recoveryRotations = 0;
  /** The account's OTHER sessions (listOwnDevices derives the current one). */
  private otherDevices: SeededOwnDevice[] = [];
  /** Server-admin flag + the accounts the admin surface serves (seeded). */
  private serverAdmin = false;
  private adminUsers = new Map<string, AdminUserDTO>();
  private adminRooms = new Map<string, AdminRoomDTO>();

  constructor(seed?: InMemoryDataLayerSeed) {
    if (seed) this.seed(seed);
  }

  // ─── Test helpers (not part of the contract) ───────────────────────────

  /** Merge new state into the mock. Existing state for unseeded keys is preserved. */
  seed(state: InMemoryDataLayerSeed): void {
    if (state.session !== undefined) this.session = state.session;
    if (state.serverInfo) this.serverInfo = state.serverInfo;
    if (state.rooms) {
      for (const room of state.rooms) this.rooms.set(room.id, room);
    }
    if (state.invites) {
      for (const invite of state.invites) this.invites.set(invite.roomId, invite);
    }
    if (state.timelines) {
      for (const [roomId, events] of Object.entries(state.timelines)) {
        this.timelines.set(roomId, events);
      }
    }
    if (state.members) {
      for (const [roomId, list] of Object.entries(state.members)) {
        // Split the membership state off the stored entry: the members map is
        // what listMembers pages, and a real adapter's MemberDTO carries no
        // membership field — storing it there would leak it to callers.
        const recorded = new Map<string, string>();
        this.members.set(
          roomId,
          list.map(({ membership, ...member }) => {
            if (membership !== undefined) recorded.set(member.userId, membership);
            return member;
          }),
        );
        // Replace-per-room, matching how the members list itself seeds.
        this.memberships.set(roomId, recorded);
      }
    }
    if (state.stateDefaults) {
      for (const [roomId, level] of Object.entries(state.stateDefaults)) {
        this.stateDefaults.set(roomId, level);
      }
    }
    if (state.boardSyncOutcomes) {
      for (const [boardId, outcome] of Object.entries(state.boardSyncOutcomes)) {
        this.boardSyncOutcomes.set(boardId, outcome);
      }
    }
    if (state.powerLevels) {
      for (const [roomId, pl] of Object.entries(state.powerLevels)) {
        // A `stateDefaults` entry wins: it is the knob board tests reach for,
        // and two records of one threshold that could disagree is exactly the
        // bug this fake exists to catch elsewhere.
        const seeded = this.stateDefaults.get(roomId);
        this.powerLevels.set(roomId, seeded === undefined ? pl : { ...pl, stateDefault: seeded });
        // Emitted because in production a power-level change arrives via sync.
        // A fake that stayed silent would let a consumer pass its tests while
        // never re-reading permissions at all.
        if (this.session) {
          this.emit({ type: "room.updated", roomId, changed: "permissions" });
        }
      }
    }
    if (state.spaces) {
      for (const space of state.spaces) {
        this.spaces.set(space.id, {
          ...space,
          canManage: space.canManage ?? canManageSpace(this.powerLevels.get(space.id)),
        });
      }
    }
    if (state.spaceChildren) {
      for (const [spaceId, children] of Object.entries(state.spaceChildren)) {
        this.spaceChildren.set(spaceId, children);
      }
    }
    if (state.publicRooms) this.directory = [...state.publicRooms];
    if (state.publicSpaces) this.spaceDirectory = [...state.publicSpaces];
    if (state.pushStatus) this.pushState = state.pushStatus;
    if (state.auditLog) this.auditLog = [...state.auditLog];
    if (state.capabilities) {
      this.caps = { ...this.caps, ...state.capabilities };
    }
    if (state.encryption) {
      this.encryptionState = { ...this.encryptionState, ...state.encryption };
    }
    if (state.devices) this.otherDevices = [...state.devices];
    if (state.serverAdmin !== undefined) this.serverAdmin = state.serverAdmin;
    if (state.adminUsers) {
      this.adminUsers = new Map(state.adminUsers.map((u) => [u.userId, u]));
    }
    if (state.adminRooms) {
      this.adminRooms = new Map(state.adminRooms.map((r) => [r.roomId, r]));
    }
  }

  /** Fire a `DataLayerEvent` as if the underlying SDK had produced it. */
  simulate(event: DataLayerEvent): void {
    this.emit(event);
  }

  /**
   * Dev/test hook: set a room's typing state and emit `typing.changed`, as if
   * an `m.typing` ephemeral event had arrived. REPLACE semantics — `userIds`
   * is the room's whole typing set, matching the contract DTO.
   */
  simulateTyping(roomId: string, userIds: string[]): void {
    this.typingByRoom.set(roomId, { roomId, userIds: [...userIds], updatedTs: Date.now() });
    this.emit({ type: "typing.changed", roomId, userIds: [...userIds] });
  }

  /**
   * Internal dispatch — used both by the test helper `simulate` and by
   * contract-fulfilling methods like `sendMessage` that need to emit
   * synthetic events as part of normal operation.
   */
  /** Test-only: emit an event the mock would not otherwise produce. */
  emitForTest(event: DataLayerEvent): void {
    this.emit(event);
  }

  private emit(event: DataLayerEvent): void {
    this.events.emit(event);
  }

  // ─── Auth ──────────────────────────────────────────────────────────────

  async discoverHomeserver(_host: string): Promise<ServerInfoDTO> {
    return this.serverInfo;
  }

  async registerAccount(server: string, username: string, password: string): Promise<void> {
    if (!username || !password) {
      throw DataLayerError.of("InvalidInput", "Username and password are required");
    }
    if (!URL.canParse(server)) {
      throw DataLayerError.of("InvalidInput", `Invalid server URL: ${server}`);
    }
    const account = `${username} ${server}`;
    if (this.registeredAccounts.has(account)) {
      throw DataLayerError.of("Conflict", "That username is taken");
    }
    this.registeredAccounts.add(account);
  }

  async loginPassword(server: string, username: string, password: string): Promise<SessionDTO> {
    if (!username || !password) {
      throw DataLayerError.of("InvalidInput", "Username and password are required");
    }
    let host: string;
    try {
      host = new URL(server).host;
    } catch {
      throw DataLayerError.of("InvalidInput", `Invalid server URL: ${server}`);
    }
    const session: SessionDTO = {
      userId: username.startsWith("@") ? username : `@${username}:${host}`,
      displayName: localpartOf(username),
      serverUrl: server,
      deviceId: `DEV_${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
      authType: "password",
    };
    this.session = session;
    return session;
  }

  async loginSsoStart(_server: string, idpId?: string): Promise<SsoFlowDTO> {
    const state = `state-${Math.random().toString(36).slice(2)}`;
    this.pendingSsoState = state;
    // Mirror the real layers: a per-provider start targets that IdP in the URL.
    const idpSegment = idpId !== undefined && idpId !== "" ? `/${encodeURIComponent(idpId)}` : "";
    return {
      authorizeUrl: `https://idp.example/authorize${idpSegment}?client_id=chat&state=${state}`,
      state,
    };
  }

  async loginSsoComplete(state: string, _code: string): Promise<SessionDTO> {
    // Mirror the Web layer's CSRF correlation: the completing `state` must match
    // the one handed out by loginSsoStart.
    if (this.pendingSsoState === null || state !== this.pendingSsoState) {
      throw DataLayerError.of(
        "InvalidInput",
        "SSO sign-in could not be verified. Please try again.",
      );
    }
    this.pendingSsoState = null;
    const session: SessionDTO = {
      userId: "@sso-user:example.org",
      displayName: "SSO User",
      serverUrl: this.serverInfo.url,
      deviceId: `DEV_${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
      authType: "sso",
    };
    this.session = session;
    return session;
  }

  async logout(): Promise<void> {
    this.session = null;
    // Encryption is session-scoped: don't let a signed-out layer keep reporting
    // ready, or leak "already bootstrapped" into the next login.
    this.encryptionState = {
      available: false,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: false,
    };
    // Recovery-key escrow tracking is session-scoped too — don't let a rotated /
    // superseded key from the prior account bleed into the next login.
    this.currentEscrowKey = null;
    this.supersededRecoveryKeys.clear();
    this.recoveryRotations = 0;
    // The device list is account-scoped: a later login (possibly as someone
    // else) must not list the previous account's sessions.
    this.otherDevices = [];
    // So is server-admin authority — it belongs to the signed-in account.
    this.serverAdmin = false;
    this.adminUsers.clear();
    this.adminRooms.clear();
  }

  async currentSession(): Promise<SessionDTO | null> {
    return this.session;
  }

  async getEncryptionState(): Promise<EncryptionStateDTO> {
    return { ...this.encryptionState };
  }

  async bootstrapEncryption(passphrase: string): Promise<EncryptionBootstrapDTO> {
    // Bootstrap needs a session/crypto — reject when signed out, matching the
    // Web layer (whose getCrypto is null with no client). Unsupported, not
    // NotAuthenticated, so both layers surface the same contract error.
    if (this.session === null) {
      throw DataLayerError.of("Unsupported", "Encryption is not available on this session");
    }
    // The strength gate is the security control — enforced at the data-layer
    // boundary on every runtime (empty passphrase fails too, since it can't be
    // acceptable). Shared with the UI meter via the same pure function.
    if (!passphraseStrength(passphrase).acceptable) {
      throw DataLayerError.of("InvalidInput", "Passphrase is too weak");
    }
    // No real crypto engine here — simulate a first-time bootstrap so UI slices
    // can be built against the in-memory layer. Idempotent once "set up".
    if (this.encryptionState.crossSigningReady && this.encryptionState.keyBackupEnabled) {
      return { recoveryKey: null };
    }
    this.encryptionState = {
      available: true,
      crossSigningReady: true,
      keyBackupEnabled: true,
      needsRecovery: false,
    };
    const recoveryKey = "EsTa BcDe FgHi JkLm NoPq RsTu VwXy Z234 5678 9abc de";
    this.currentEscrowKey = recoveryKey;
    return { recoveryKey };
  }

  async changeRecoveryPassphrase(passphrase: string): Promise<EncryptionBootstrapDTO> {
    // Rotation needs a session/crypto — same signed-out error as bootstrap.
    if (this.session === null) {
      throw DataLayerError.of("Unsupported", "Encryption is not available on this session");
    }
    // Same strength gate as bootstrap (empty/weak → InvalidInput).
    if (!passphraseStrength(passphrase).acceptable) {
      throw DataLayerError.of("InvalidInput", "Passphrase is too weak");
    }
    // This is ROTATION, not fresh setup: it requires an already-set-up account.
    // Callers with no 4S at all must use bootstrapEncryption instead.
    if (!this.encryptionState.crossSigningReady || !this.encryptionState.keyBackupEnabled) {
      throw DataLayerError.of("Unsupported", "Encryption isn’t set up yet — bootstrap first");
    }
    // Supersede the prior key so a later restore(oldKey) is rejected (the single
    // old-key product rule). Then mint a DISTINCT new escrow.
    if (this.currentEscrowKey !== null) {
      this.supersededRecoveryKeys.add(this.currentEscrowKey.trim());
    }
    this.recoveryRotations += 1;
    const recoveryKey = `EsRo Tate ${String(this.recoveryRotations)} BcDe FgHi JkLm NoPq RsTu VwXy Z234 5678`;
    this.currentEscrowKey = recoveryKey;
    return { recoveryKey };
  }

  async restoreEncryption(recoveryKey: string): Promise<void> {
    // No real crypto engine here — simulate a restore so UI slices can be built
    // against it. Reject signed-out (Unsupported, matching Web) and an empty code.
    if (this.session === null) {
      throw DataLayerError.of("Unsupported", "Encryption is not available on this session");
    }
    if (recoveryKey.trim() === "") {
      throw DataLayerError.of("InvalidInput", "That doesn’t look like a valid recovery code");
    }
    // A key retired by a rotation opens nothing — restore reads only the current
    // default key (Codex P1 #3). Model it as an invalid code.
    if (this.supersededRecoveryKeys.has(recoveryKey.trim())) {
      throw DataLayerError.of("InvalidInput", "That recovery key has been superseded");
    }
    this.encryptionState = {
      available: true,
      crossSigningReady: true,
      keyBackupEnabled: true,
      needsRecovery: false,
    };
  }

  async resetEncryption(_password: string): Promise<EncryptionBootstrapDTO> {
    // Keep contract parity with Web: destructive lost-code reset is unavailable
    // until it can be authenticated before deleting existing encryption state.
    if (this.session === null) {
      throw DataLayerError.of("Unsupported", "Encryption is not available on this session");
    }
    throw DataLayerError.of(
      "Unsupported",
      "Resetting encryption is unavailable because it cannot be authenticated before deleting existing encryption state.",
    );
  }

  async listOwnDevices(): Promise<OwnDeviceDTO[]> {
    const session = this.requireSession();
    const current: OwnDeviceDTO = {
      deviceId: session.deviceId,
      displayName: null,
      isCurrent: true,
      // No real crypto engine: the current device's verdict mirrors the modeled
      // encryption state (cross-signed once bootstrap/restore ran; unknown while
      // crypto is off).
      verified: this.encryptionState.available ? this.encryptionState.crossSigningReady : null,
      lastSeenTs: null,
      lastSeenIp: null,
    };
    const others = this.otherDevices.map(
      (d): OwnDeviceDTO => ({
        deviceId: d.deviceId,
        displayName: d.displayName ?? null,
        isCurrent: false,
        verified: d.verified === undefined ? false : d.verified,
        lastSeenTs: d.lastSeenTs ?? null,
        lastSeenIp: d.lastSeenIp ?? null,
      }),
    );
    // Current session first (contract), then most recently seen; unknown last.
    others.sort((a, b) => (b.lastSeenTs ?? -1) - (a.lastSeenTs ?? -1));
    return [current, ...others];
  }

  async signOutDevice(deviceId: string, password: string): Promise<void> {
    const session = this.requireSession();
    if (deviceId === session.deviceId) {
      throw DataLayerError.of("InvalidInput", "Use sign out to end this session");
    }
    // Device deletion is UIA-guarded on a real server — model the password check.
    if (password === "") {
      throw DataLayerError.of("InvalidInput", "Your password is required to sign out a device");
    }
    this.otherDevices = this.otherDevices.filter((d) => d.deviceId !== deviceId);
  }

  async signOutOtherDevices(password: string): Promise<void> {
    this.requireSession();
    if (password === "") {
      throw DataLayerError.of(
        "InvalidInput",
        "Your password is required to sign out all other devices",
      );
    }
    // The mock list holds only NON-current devices; a bulk sign-out clears them all.
    this.otherDevices = [];
  }

  // ─── Server admin (model A; the mock's flag stands in for the homeserver) ─

  async isServerAdmin(): Promise<boolean> {
    // A probe, never a throw: false when signed out or simply not an admin.
    return this.session !== null && this.serverAdmin;
  }

  async listUsers(cursor: string | null, limit: number): Promise<Page<AdminUserDTO>> {
    this.requireSession();
    requirePositiveLimit(limit);
    if (!this.serverAdmin) {
      throw DataLayerError.of("Forbidden", "You need server-admin access to list accounts");
    }
    return paginatePage([...this.adminUsers.values()], cursor, limit);
  }

  async deactivateUser(userId: string): Promise<void> {
    const session = this.requireSession();
    if (userId === session.userId) {
      throw DataLayerError.of(
        "InvalidInput",
        "You can’t deactivate your own account from the admin console",
      );
    }
    if (!this.serverAdmin) {
      throw DataLayerError.of("Forbidden", "You need server-admin access to deactivate accounts");
    }
    const user = this.adminUsers.get(userId);
    if (!user) throw DataLayerError.of("NotFound", `Unknown account: ${userId}`);
    this.adminUsers.set(userId, { ...user, deactivated: true });
  }

  async resetUserPassword(userId: string, newPassword: string): Promise<void> {
    this.requireSession();
    if (newPassword === "") {
      throw DataLayerError.of("InvalidInput", "A new password is required");
    }
    if (!this.serverAdmin) {
      throw DataLayerError.of("Forbidden", "You need server-admin access to reset passwords");
    }
    if (!this.adminUsers.has(userId)) {
      throw DataLayerError.of("NotFound", `Unknown account: ${userId}`);
    }
    // The mock stores no credentials — validating inputs and authority is the
    // contract-relevant behavior.
  }

  async updateAdminUser(userId: string, patch: AdminUserUpdate): Promise<void> {
    const session = this.requireSession();
    if (patch.admin !== undefined && userId === session.userId) {
      throw DataLayerError.of(
        "InvalidInput",
        "You can’t change your own server-admin status from the admin console",
      );
    }
    if (!this.serverAdmin) {
      throw DataLayerError.of("Forbidden", "You need server-admin access to manage accounts");
    }
    if (
      patch.admin === undefined &&
      patch.displayName === undefined &&
      patch.avatarUrl === undefined
    ) {
      throw DataLayerError.of("InvalidInput", "Nothing to update");
    }
    const user = this.adminUsers.get(userId);
    if (!user) throw DataLayerError.of("NotFound", `Unknown account: ${userId}`);
    this.adminUsers.set(userId, {
      ...user,
      ...(patch.admin !== undefined ? { isServerAdmin: patch.admin } : {}),
      // "" clears the display name (→ null in the DTO). avatarUrl isn't part of
      // AdminUserDTO, so it's a no-op on the mock — the real layers PUT it;
      // validating authority + inputs is the contract-relevant behaviour.
      ...(patch.displayName !== undefined
        ? { displayName: patch.displayName === "" ? null : patch.displayName }
        : {}),
    });
  }

  async createUser(
    localpart: string,
    password: string,
    displayName?: string,
  ): Promise<AdminUserDTO> {
    const session = this.requireSession();
    const trimmed = localpart.trim();
    // The same conservative shape Matrix localparts use; a full id is not
    // accepted here (the method qualifies to the home domain itself).
    if (trimmed === "" || !/^[a-z0-9._=/-]+$/.test(trimmed)) {
      throw DataLayerError.of("InvalidInput", "That doesn’t look like a valid username");
    }
    if (password === "") {
      throw DataLayerError.of("InvalidInput", "A password is required");
    }
    if (!this.serverAdmin) {
      throw DataLayerError.of("Forbidden", "You need server-admin access to create accounts");
    }
    const userId = `@${trimmed}:${domainOf(session.userId)}`;
    if (this.adminUsers.has(userId)) {
      throw DataLayerError.of("InvalidInput", `${userId} already exists`);
    }
    const created: AdminUserDTO = {
      userId,
      displayName: displayName ?? null,
      isServerAdmin: false,
      deactivated: false,
    };
    this.adminUsers.set(userId, created);
    return created;
  }

  async listAllRooms(cursor: string | null, limit: number): Promise<Page<AdminRoomDTO>> {
    this.requireSession();
    requirePositiveLimit(limit);
    if (!this.serverAdmin) {
      throw DataLayerError.of("Forbidden", "You need server-admin access to list all rooms");
    }
    return paginatePage([...this.adminRooms.values()], cursor, limit);
  }

  async destroyRoom(roomId: string): Promise<void> {
    this.requireSession();
    if (!this.serverAdmin) {
      throw DataLayerError.of("Forbidden", "You need server-admin access to destroy rooms");
    }
    if (!this.adminRooms.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    this.adminRooms.delete(roomId);
    // If the admin is also a member, their own views lose it too — and a
    // destroyed room can be a SPACE (its tree entries go with it).
    const knewRoom = this.rooms.delete(roomId);
    const knewSpace = this.spaces.delete(roomId);
    this.spaceChildren.delete(roomId);
    if (knewRoom || knewSpace) this.emit({ type: "room.removed", roomId });
  }

  // ─── Rooms / Spaces / DMs ──────────────────────────────────────────────

  async listSpaces(): Promise<SpaceDTO[]> {
    this.requireSession();
    return [...this.spaces.values()];
  }

  async getSpaceTree(spaceId: string): Promise<SpaceTreeDTO> {
    this.requireSession();
    const space = this.spaces.get(spaceId);
    if (!space) throw DataLayerError.of("NotFound", `Unknown space: ${spaceId}`);
    // Resolve child names live from the room store (like Web reads them off the
    // SDK) so a later rename isn't stale; the name stored at add time is the
    // fallback for children we don't have a room for.
    const children = (this.spaceChildren.get(spaceId) ?? []).map((c) => {
      const name = this.rooms.get(c.id)?.name;
      return name !== undefined ? { ...c, name } : c;
    });
    return { space, children };
  }

  async listRooms(filter: RoomFilter): Promise<RoomDTO[]> {
    this.requireSession();
    let rooms = [...this.rooms.values()];
    if (filter.isDm !== undefined) rooms = rooms.filter((r) => r.isDm === filter.isDm);
    if (filter.hasUnread === true) rooms = rooms.filter((r) => r.unread.total > 0);
    if (filter.spaceId !== undefined) {
      const inSpace = filter.spaceId;
      rooms = rooms.filter((r) => r.spaceIds.includes(inSpace));
    }
    if (filter.search) {
      const needle = filter.search.toLowerCase();
      rooms = rooms.filter((r) => r.name.toLowerCase().includes(needle));
    }
    rooms.sort((a, b) => b.lastActivityTs - a.lastActivityTs);
    return rooms;
  }

  async getRoom(roomId: string): Promise<RoomDetailDTO> {
    this.requireSession();
    const room = this.rooms.get(roomId);
    if (room) return room;
    // A Space is a room — resolve it (as an isSpace detail) so callers like the
    // room pane can recognise a space id rather than 404 on it.
    const space = this.spaces.get(roomId);
    if (space) {
      return {
        id: space.id,
        name: space.name,
        ...(space.topic !== undefined ? { topic: space.topic } : {}),
        ...(space.avatarUrl !== undefined ? { avatarUrl: space.avatarUrl } : {}),
        ...(space.avatarMxc !== undefined ? { avatarMxc: space.avatarMxc } : {}),
        memberCount: this.members.get(roomId)?.length ?? 1,
        unread: { total: 0, highlight: 0, notification: 0 },
        isDm: false,
        isSpace: true,
        encryption: { kind: "off" },
        powerLevel: this.powerLevels.get(roomId)?.ownLevel ?? 0,
        lastActivityTs: 0,
        joinRule: this.spaceJoinRules.get(roomId) ?? "invite",
        historyVisibility: "shared",
        spaceIds: [],
      };
    }
    throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
  }

  async listDms(): Promise<RoomDTO[]> {
    return this.listRooms({ isDm: true });
  }

  async searchPublicRooms(
    query: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<PublicRoomDTO>> {
    this.requireSession();
    return paginate(filterDirectory(this.directory, query), cursor, limit);
  }

  async searchPublicSpaces(
    query: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<PublicRoomDTO>> {
    this.requireSession();
    return paginate(filterDirectory(this.spaceDirectory, query), cursor, limit);
  }

  async searchUsers(term: string, limit: number): Promise<UserSearchResultDTO[]> {
    const session = this.requireSession();
    requirePositiveLimit(limit);
    const needle = term.trim().toLowerCase();
    if (!needle) return [];
    // Everyone this layer knows of: members of any room, plus server accounts.
    const people = new Map<string, UserSearchResultDTO>();
    for (const list of this.members.values()) {
      for (const m of list) {
        if (!people.has(m.userId)) {
          people.set(m.userId, {
            userId: m.userId,
            displayName: m.displayName,
            ...(m.avatarMxc ? { avatarMxc: m.avatarMxc } : {}),
          });
        }
      }
    }
    for (const u of this.adminUsers.values()) {
      if (!people.has(u.userId) && !u.deactivated) {
        people.set(u.userId, { userId: u.userId, displayName: u.displayName ?? u.userId });
      }
    }
    people.delete(session.userId);
    return [...people.values()]
      .filter(
        (p) =>
          p.userId.toLowerCase().includes(needle) || p.displayName.toLowerCase().includes(needle),
      )
      .sort((a, b) => a.displayName.localeCompare(b.displayName))
      .slice(0, limit);
  }

  async createDm(userId: string): Promise<RoomDTO> {
    const session = this.requireSession();
    if (!userId.trim()) throw DataLayerError.of("InvalidInput", "userId is required");
    // Accept a bare localpart — qualify with our home domain.
    const target = qualifyUserId(userId, domainOf(session.userId));
    // Reuse an existing DM with this user rather than creating a duplicate.
    const existingId = this.dmsByUser.get(target);
    if (existingId !== undefined) {
      const existing = this.rooms.get(existingId);
      if (existing) {
        this.emit({ type: "room.updated", roomId: existing.id });
        return existing;
      }
    }
    const id = `!dm-${Math.random().toString(36).slice(2)}:mock`;
    const dm: RoomDetailDTO = {
      id,
      name: target,
      memberCount: 2,
      unread: { total: 0, highlight: 0, notification: 0 },
      isDm: true,
      isSpace: false,
      encryption: { kind: "off" },
      powerLevel: 100,
      lastActivityTs: Date.now(),
      joinRule: "invite",
      historyVisibility: "shared",
      spaceIds: [],
    };
    this.rooms.set(id, dm);
    this.dmsByUser.set(target, id);
    // Emit so the central router refreshes the room list with the new DM.
    this.emit({ type: "room.updated", roomId: dm.id });
    return dm;
  }

  async createRoom(input: CreateRoomInput): Promise<RoomDTO> {
    const session = this.requireSession();
    const name = input.name.trim();
    if (!name) throw DataLayerError.of("InvalidInput", "Room name is required");
    // Same E2EE-readiness bar as the Web layer (irreversible; keys must be
    // cross-signable/backupable from the start).
    if (input.encrypted === true && !isEncryptionReadyForRoom(this.encryptionState)) {
      throw DataLayerError.of("Unsupported", "Encryption isn’t fully set up on this session");
    }
    const id = `!room-${Math.random().toString(36).slice(2)}:mock`;
    const canonicalAlias =
      input.visibility === "public" ? mintHiddenAlias(name, session.userId) : undefined;
    const room: RoomDetailDTO = {
      id,
      name,
      ...(canonicalAlias !== undefined ? { canonicalAlias } : {}),
      memberCount: 1,
      unread: { total: 0, highlight: 0, notification: 0 },
      isDm: false,
      isSpace: false,
      encryption:
        input.encrypted === true
          ? { kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" }
          : { kind: "off" },
      powerLevel: 100,
      lastActivityTs: Date.now(),
      // "public" → anyone can join; "private" → invite-only.
      joinRule: input.visibility === "public" ? "public" : "invite",
      historyVisibility: "shared",
      spaceIds: [],
    };
    this.rooms.set(id, room);
    // Public rooms are published to the directory so searchPublicRooms finds
    // them; the alias mirrors Web's room_alias_name option.
    if (input.visibility === "public") {
      this.directory.push({
        id,
        name,
        ...(canonicalAlias !== undefined ? { alias: canonicalAlias } : {}),
        memberCount: 1,
      });
    }
    // Emit so the central router refreshes the room list with the new room.
    this.emit({ type: "room.updated", roomId: room.id });
    return room;
  }

  async createSpace(input: CreateSpaceInput): Promise<SpaceDTO> {
    const session = this.requireSession();
    const name = input.name.trim();
    if (!name) throw DataLayerError.of("InvalidInput", "Space name is required");
    const id = `!space-${Math.random().toString(36).slice(2)}:mock`;
    const space: SpaceDTO = { id, name, childCount: 0, canManage: true };
    this.spaces.set(id, space);
    this.spaceJoinRules.set(id, input.visibility === "public" ? "public" : "invite");
    // The creator is admin — seed power levels so getPowerLevels resolves and the
    // "Manage space" gate (power to send space state) lights up for them.
    this.powerLevels.set(id, {
      defaultUserLevel: 0,
      events: {},
      users: { [session.userId]: 100 },
      redact: 50,
      // Matrix's default: a fresh space lets any member invite until someone
      // raises the bar.
      invite: 0,
      stateDefault: 50,
      ownLevel: 100,
    });
    // Seed the creator as the first member so the People list isn't empty.
    this.members.set(id, [
      {
        userId: session.userId,
        displayName: session.displayName,
        powerLevel: 100,
        role: roleForLevel(100),
        presence: "online",
      },
    ]);
    // Deliberately NOT published to the public-room directory: that backs the
    // "Join room" search, and surfacing a space there lets it be joined through
    // the room flow (opening a timeline-less space as a RoomView). Spaces get
    // their own discovery affordance later; until then they stay out of search.

    // Default channel ("general") — so the space has a place to chat
    // from the start (mirrors the Web layer). A normal room, added as a suggested
    // child; the creator is a member.
    const channelId = `!room-${Math.random().toString(36).slice(2)}:mock`;
    this.rooms.set(channelId, {
      id: channelId,
      name: LANDING_CHANNEL_NAME,
      memberCount: 1,
      unread: { total: 0, highlight: 0, notification: 0 },
      isDm: false,
      isSpace: false,
      encryption: { kind: "off" },
      powerLevel: 100,
      lastActivityTs: Date.now(),
      joinRule: input.visibility === "public" ? "public" : "restricted",
      historyVisibility: "shared",
      spaceIds: [id],
    });
    this.members.set(channelId, [
      {
        userId: session.userId,
        displayName: session.displayName,
        powerLevel: 100,
        role: roleForLevel(100),
        presence: "online",
      },
    ]);
    this.spaceChildren.set(id, [
      { id: channelId, name: LANDING_CHANNEL_NAME, kind: "room", suggested: true },
    ]);
    space.childCount = 1;

    this.emitSpaceUpdated(space);
    return space;
  }

  async addRoomToSpace(spaceId: string, roomId: string, suggested: boolean): Promise<void> {
    this.requireSession();
    const space = this.spaces.get(spaceId);
    if (!space) throw DataLayerError.of("NotFound", `Unknown space: ${spaceId}`);
    const children = this.spaceChildren.get(spaceId) ?? [];
    const existing = children.find((c) => c.id === roomId);
    if (existing) {
      existing.suggested = suggested;
    } else {
      const child = this.rooms.get(roomId);
      children.push({
        id: roomId,
        name: child?.name ?? roomId,
        kind: this.spaces.has(roomId) ? "space" : "room",
        suggested,
      });
      this.spaceChildren.set(spaceId, children);
    }
    space.childCount = children.length;
    this.emitSpaceUpdated(space);
  }

  async removeRoomFromSpace(spaceId: string, roomId: string): Promise<void> {
    this.requireSession();
    const space = this.spaces.get(spaceId);
    if (!space) throw DataLayerError.of("NotFound", `Unknown space: ${spaceId}`);
    const children = (this.spaceChildren.get(spaceId) ?? []).filter((c) => c.id !== roomId);
    this.spaceChildren.set(spaceId, children);
    space.childCount = children.length;
    this.emitSpaceUpdated(space);
  }

  async getSpaceRooms(spaceId: string): Promise<SpaceRoomDTO[]> {
    this.requireSession();
    if (!this.spaces.has(spaceId)) throw DataLayerError.of("NotFound", `Unknown space: ${spaceId}`);
    // Mirror the Web hierarchy view: each child's metadata comes from the room
    // store when we have it (joined), else the stored child ref (the name set at
    // add time stands in for an unjoined room). `joined` = we hold the room.
    return (this.spaceChildren.get(spaceId) ?? []).map((c) => {
      const room = this.rooms.get(c.id);
      return {
        id: c.id,
        name: room?.name ?? c.name,
        ...(room?.topic !== undefined ? { topic: room.topic } : {}),
        ...(room?.avatarUrl !== undefined ? { avatarUrl: room.avatarUrl } : {}),
        ...(room?.avatarMxc !== undefined ? { avatarMxc: room.avatarMxc } : {}),
        memberCount: room?.memberCount ?? 0,
        suggested: c.suggested,
        joined: room !== undefined,
        isSpace: c.kind === "space" || this.spaces.has(c.id),
      };
    });
  }

  /**
   * Emit `room.updated` for a space (a Space is a room) so the spaces list +
   * the open space tree invalidate. The event carries only the id; the router
   * re-fetches what changed.
   */
  private emitSpaceUpdated(space: SpaceDTO): void {
    this.emit({ type: "room.updated", roomId: space.id });
  }

  async updateRoom(roomId: string, patch: RoomSettingsPatch): Promise<void> {
    const session = this.requireSession();
    const room = this.rooms.get(roomId);
    if (!room) {
      // A Space is editable too (name / description / visibility). Spaces live
      // in their own store with a tracked join rule.
      const space = this.spaces.get(roomId);
      if (space) {
        if (patch.name !== undefined) {
          const name = patch.name.trim();
          if (name === "") throw DataLayerError.of("InvalidInput", "Space name is required");
          space.name = name;
        }
        if (patch.topic !== undefined) space.topic = patch.topic;
        if (patch.visibility !== undefined) {
          this.spaceJoinRules.set(roomId, patch.visibility === "public" ? "public" : "invite");
        }
        this.emitSpaceUpdated(space);
        return;
      }
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name === "") throw DataLayerError.of("InvalidInput", "Room name is required");
      room.name = name;
      // Keep any public-directory entry's display name in sync so dev search
      // finds the room by its new name (and not the stale old one).
      const dirEntry = this.directory.find((r) => r.id === roomId);
      if (dirEntry) dirEntry.name = name;
    }
    if (patch.topic !== undefined) room.topic = patch.topic;
    if (patch.visibility !== undefined) {
      room.joinRule = patch.visibility === "public" ? "public" : "invite";
      // Going public without a handle yet → mint a hidden unique alias (mirrors
      // createRoom) so the room has a stable shareable address even where the
      // directory is restricted. An existing alias is preserved.
      if (patch.visibility === "public" && room.canonicalAlias === undefined) {
        const minted = mintHiddenAlias(room.name, session.userId);
        if (minted !== undefined) room.canonicalAlias = minted;
      }
      // Keep the directory in sync (mirrors the Web layer's join-rule + directory
      // visibility changes).
      const idx = this.directory.findIndex((r) => r.id === roomId);
      if (patch.visibility === "public" && idx < 0) {
        this.directory.push({
          id: roomId,
          name: room.name,
          ...(room.canonicalAlias !== undefined ? { alias: room.canonicalAlias } : {}),
          memberCount: room.memberCount,
        });
      } else if (patch.visibility === "private" && idx >= 0) {
        this.directory.splice(idx, 1);
      }
    }
    this.emit({ type: "room.updated", roomId: room.id });
  }

  async enableRoomEncryption(roomId: string): Promise<void> {
    this.requireSession();
    const room = this.rooms.get(roomId);
    if (!room) throw DataLayerError.of("NotFound", "Room not found");
    if (room.encryption.kind === "e2ee") {
      throw DataLayerError.of("InvalidInput", "This room is already encrypted");
    }
    // Parity with createRoom's encrypted guard: enabling encryption is
    // irreversible, so refuse it unless the account's own E2EE is fully set up.
    if (!isEncryptionReadyForRoom(this.encryptionState)) {
      throw DataLayerError.of("Unsupported", "Encryption isn’t fully set up on this session");
    }
    room.encryption = { kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" };
    this.emit({ type: "room.updated", roomId: room.id });
  }

  async setRoomAvatar(roomId: string, image: Blob): Promise<void> {
    this.requireSession();
    const room = this.rooms.get(roomId);
    const space = this.spaces.get(roomId);
    if (!room && !space) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    const mxc = `mxc://mock/${Math.random().toString(36).slice(2)}`;
    this.media.set(mxc, image);
    if (room) room.avatarMxc = mxc;
    if (space) space.avatarMxc = mxc;
    this.emitRoomUpdated(roomId);
  }

  async uploadMedia(blob: Blob): Promise<string> {
    this.requireSession();
    const mxc = `mxc://mock/${Math.random().toString(36).slice(2)}`;
    // Stored, so a resolveMedia of the returned uri round-trips — a test that
    // uploads a thumbnail and then renders it exercises the real path.
    this.media.set(mxc, blob);
    return mxc;
  }

  async getGlobalAccountData(
    type: string,
    expectedUserId?: string,
  ): Promise<Record<string, unknown> | null> {
    // Scoped by USER, not just type: the layer outlives a sign-out, and one
    // account's pointer must not be readable — or overwritable — by the next
    // account that signs in on the same instance.
    const { userId } = this.requireSession();
    if (expectedUserId !== undefined && userId !== expectedUserId) {
      throw DataLayerError.of("Forbidden", "The signed-in account changed");
    }
    return this.accountData.get(JSON.stringify([userId, type])) ?? null;
  }

  async setGlobalAccountData(
    type: string,
    content: Record<string, unknown>,
    expectedUserId?: string,
  ): Promise<void> {
    const { userId } = this.requireSession();
    if (expectedUserId !== undefined && userId !== expectedUserId) {
      throw DataLayerError.of("Forbidden", "The signed-in account changed");
    }
    this.accountData.set(JSON.stringify([userId, type]), content);
    // In production a write is echoed back through sync as an account-data
    // update; the fake emits it directly so a subscriber (e.g. the router that
    // invalidates channel sections) re-reads exactly as it would live.
    this.emit({ type: "account_data.updated", eventType: type });
  }

  async setProfileAvatar(image: Blob): Promise<void> {
    const session = this.requireSession();
    const mxc = `mxc://mock/${Math.random().toString(36).slice(2)}`;
    this.media.set(mxc, image);
    this.session = { ...session, avatarMxc: mxc };
    this.emit({ type: "session.state", state: "online" });
  }

  async setDisplayName(name: string): Promise<void> {
    const session = this.requireSession();
    const trimmed = name.trim();
    if (trimmed === "") throw DataLayerError.of("InvalidInput", "Display name can’t be empty");
    this.session = { ...session, displayName: trimmed };
    this.emit({ type: "session.state", state: "online" });
  }

  async resolveMedia(mxc: string): Promise<Blob> {
    this.requireSession();
    const blob = this.media.get(mxc);
    if (!blob) throw DataLayerError.of("NotFound", `Unknown media: ${mxc}`);
    return blob;
  }

  async joinRoom(idOrAlias: string): Promise<RoomDTO> {
    const session = this.requireSession();
    // Accept a bare name — qualify into an alias on our home domain.
    const target = qualifyRoomQuery(idOrAlias, domainOf(session.userId));
    // Accepting a pending invite (joinRoom is the accept action): promote it to
    // a joined room and drop it from the invite list. Match by the qualified
    // target or the raw id (the invites surface passes the bare room id).
    const invite = this.invites.get(target) ?? this.invites.get(idOrAlias);
    if (invite) {
      this.invites.delete(invite.roomId);
      // A space invite joins into the spaces store (it shows in the rail, never
      // the room list / a RoomView) and reports isSpace so the caller routes it
      // to space selection.
      if (invite.isSpace === true) {
        const space: SpaceDTO = {
          id: invite.roomId,
          name: invite.name,
          childCount: 0,
          canManage: false,
        };
        this.spaces.set(space.id, space);
        this.emitSpaceUpdated(space);
        return {
          id: space.id,
          name: space.name,
          memberCount: 1,
          unread: { total: 0, highlight: 0, notification: 0 },
          isDm: false,
          isSpace: true,
          joinRule: "invite",
          encryption: { kind: "off" },
          powerLevel: 0,
          lastActivityTs: Date.now(),
        };
      }
      const accepted: RoomDetailDTO = {
        id: invite.roomId,
        name: invite.name,
        ...(invite.avatarUrl !== undefined ? { avatarUrl: invite.avatarUrl } : {}),
        memberCount: 2,
        unread: { total: 0, highlight: 0, notification: 0 },
        isDm: invite.isDm,
        isSpace: false,
        encryption: { kind: "off" },
        powerLevel: 0,
        lastActivityTs: Date.now(),
        joinRule: "invite",
        historyVisibility: "shared",
        spaceIds: [],
      };
      this.rooms.set(accepted.id, accepted);
      this.emit({ type: "room.updated", roomId: accepted.id });
      return accepted;
    }
    const existing = this.rooms.get(target);
    if (existing) {
      this.emit({ type: "room.updated", roomId: existing.id });
      return existing;
    }
    const byAlias = [...this.rooms.values()].find((r) => r.canonicalAlias === target);
    if (byAlias) {
      this.emit({ type: "room.updated", roomId: byAlias.id });
      return byAlias;
    }
    // Joining a public-space directory entry: promote it into the spaces store
    // (it belongs in the rail, never a RoomView) and report isSpace so the caller
    // routes it to space selection rather than opening a timeline.
    const publicSpace = this.spaceDirectory.find(
      (s) => s.id === target || (s.alias !== undefined && s.alias === target),
    );
    if (publicSpace) {
      const space: SpaceDTO = {
        id: publicSpace.id,
        name: publicSpace.name,
        childCount: 0,
        canManage: false,
      };
      this.spaces.set(space.id, space);
      this.emitSpaceUpdated(space);
      return {
        id: space.id,
        name: space.name,
        memberCount: publicSpace.memberCount,
        unread: { total: 0, highlight: 0, notification: 0 },
        isDm: false,
        isSpace: true,
        joinRule: "public",
        encryption: { kind: "off" },
        powerLevel: 0,
        lastActivityTs: Date.now(),
      };
    }
    const room: RoomDetailDTO = {
      id: target,
      name: target,
      memberCount: 1,
      unread: { total: 0, highlight: 0, notification: 0 },
      isDm: false,
      isSpace: false,
      encryption: { kind: "off" },
      powerLevel: 0,
      lastActivityTs: Date.now(),
      joinRule: "public",
      historyVisibility: "shared",
      spaceIds: [],
    };
    this.rooms.set(room.id, room);
    // Emit so the central router refreshes the room list with the new room.
    this.emit({ type: "room.updated", roomId: room.id });
    return room;
  }

  async leaveRoom(roomId: string): Promise<void> {
    this.requireSession();
    const existed = this.rooms.delete(roomId);
    // A Space is a room — leaving it drops it from the rail too.
    const wasSpace = this.spaces.delete(roomId);
    if (wasSpace) {
      this.spaceChildren.delete(roomId);
      this.spaceJoinRules.delete(roomId);
    }
    // leaveRoom is also the decline action for a pending invite.
    const wasInvite = this.invites.delete(roomId);
    this.timelines.delete(roomId);
    this.members.delete(roomId);
    this.memberships.delete(roomId);
    this.powerLevels.delete(roomId);
    this.readUpTo.delete(roomId);
    // Emit so the list / rail drops it (idempotent: only when it was present as a
    // joined room, a joined space, or a pending invite).
    if (existed || wasSpace || wasInvite) this.emit({ type: "room.removed", roomId });
  }

  async listInvites(): Promise<RoomInviteDTO[]> {
    this.requireSession();
    return [...this.invites.values()];
  }

  // ─── Timeline / Messages ───────────────────────────────────────────────

  async getTimeline(roomId: string, before: string | null, limit: number): Promise<TimelineDTO> {
    this.requireSession();
    requirePositiveLimit(limit);
    if (!this.rooms.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    const events = this.timelines.get(roomId) ?? [];
    const endIndex = before === null ? events.length : events.findIndex((e) => e.id === before);
    const cutoff = endIndex < 0 ? events.length : endIndex;
    const start = Math.max(0, cutoff - limit);
    const slice = events.slice(start, cutoff);
    return {
      roomId,
      events: slice,
      prevCursor: start > 0 ? (events[start - 1]?.id ?? null) : null,
      nextCursor: cutoff < events.length ? (events[cutoff]?.id ?? null) : null,
    };
  }

  async getReadMarker(roomId: string): Promise<string | null> {
    this.requireSession();
    if (!this.rooms.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    return this.readUpTo.get(roomId) ?? null;
  }

  async getTyping(roomId: string): Promise<TypingDTO> {
    this.requireSession();
    if (!this.rooms.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    // Fresh DTO, never the stored one by reference — a caller mutating the
    // array would otherwise rewrite the layer's state.
    const stored = this.typingByRoom.get(roomId);
    return { roomId, userIds: [...(stored?.userIds ?? [])], updatedTs: stored?.updatedTs ?? 0 };
  }

  async setTyping(roomId: string, typing: boolean): Promise<void> {
    this.requireSession();
    if (!this.rooms.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    this.typingCalls.push({ roomId, typing });
  }

  async sendMessage(roomId: string, content: SendContentDTO, txnId: string): Promise<EventDTO> {
    const session = this.requireSession();
    if (!this.rooms.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    if (!content.plain.trim()) {
      throw DataLayerError.of("InvalidInput", "Cannot send an empty message");
    }
    const event: EventDTO = {
      id: `local:${txnId}`,
      roomId,
      senderId: session.userId,
      senderDisplayName: session.displayName,
      ts: Date.now(),
      content,
      reactions: [],
      status: "pending",
      txnId,
    };
    const tl = this.timelines.get(roomId) ?? [];
    tl.push(event);
    this.timelines.set(roomId, tl);
    // Contract: sendMessage emits a `timeline.event` for the pending
    // optimistic echo so the central router invalidates
    // ["timeline", roomId] and the UI re-renders with the new message.
    // Without this emit, the cache stays stale (timelines have
    // staleTime: Infinity) and the composer can clear after success
    // while the room body still shows the old timeline. Real data
    // layers fire this via the SDK's local-echo events; the mock fires
    // it directly so behavior matches.
    this.emit({ type: "timeline.event", roomId, event });
    return event;
  }

  async resendMessage(roomId: string, txnId: string): Promise<void> {
    this.requireSession();
    // Match only an *unsent* echo. A locally-originated delivered message keeps
    // its txnId (see EventDTO.txnId), so a bare txnId match would wrongly
    // "resend" a message that already landed. `status !== "sent"` mirrors the
    // Web layer's `status !== EventStatus.SENT` filter.
    const target = this.timelines
      .get(roomId)
      ?.find((e) => e.txnId === txnId && e.status !== "sent");
    if (!target) throw DataLayerError.of("NotFound", `No unsent message for txn: ${txnId}`);
    target.status = "sent";
    delete target.failure;
    this.emit({ type: "timeline.event", roomId, event: { ...target } });
  }

  async cancelMessage(roomId: string, txnId: string): Promise<void> {
    this.requireSession();
    const tl = this.timelines.get(roomId);
    // Same unsent-only guard as resendMessage: never discard a delivered message
    // that happens to retain its txnId.
    const idx = tl?.findIndex((e) => e.txnId === txnId && e.status !== "sent") ?? -1;
    if (!tl || idx < 0) throw DataLayerError.of("NotFound", `No unsent message for txn: ${txnId}`);
    const [removed] = tl.splice(idx, 1);
    // `idx >= 0` was checked above, so the splice always yields one element —
    // but the tuple type does not say so, and spreading a possibly-undefined
    // value would emit an event with every field absent rather than failing.
    if (!removed) throw DataLayerError.of("NotFound", `No unsent message for txn: ${txnId}`);
    // Emit so the router invalidates the timeline page; getTimeline no longer
    // returns the cancelled echo, so the bubble disappears.
    this.emit({ type: "timeline.event", roomId, event: { ...removed } });
  }

  async editMessage(roomId: string, eventId: string, content: SendContentDTO): Promise<EventDTO> {
    const session = this.requireSession();
    if (!content.plain.trim())
      throw DataLayerError.of("InvalidInput", "Cannot send an empty message");
    const target = this.timelines.get(roomId)?.find((e) => e.id === eventId);
    if (!target) throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`);
    if (target.senderId !== session.userId) {
      throw DataLayerError.of("Forbidden", "You can only edit your own messages");
    }
    const original = target.content;
    target.content = content;
    target.edit = { editedAt: Date.now(), original };
    // Emit so the central router invalidates the timeline page (staleTime is
    // Infinity, so without this the edit never re-renders in the dev/default
    // data layer). Mirrors what the web SDK bridge emits.
    this.emit({ type: "timeline.edit", roomId, eventId, newContent: target.content });
    return target;
  }

  async redactMessage(roomId: string, eventId: string, reason: string | null): Promise<void> {
    this.requireSession();
    const target = this.timelines.get(roomId)?.find((e) => e.id === eventId);
    if (!target) throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`);
    target.content = reason !== null ? { kind: "redacted", reason } : { kind: "redacted" };
    // Emit so the central router invalidates the timeline page (staleTime is
    // Infinity). Mirrors the web SDK bridge's timeline.redaction.
    this.emit({ type: "timeline.redaction", roomId, eventId });
  }

  async addReaction(roomId: string, eventId: string, emoji: string): Promise<void> {
    const session = this.requireSession();
    if (!emoji.trim()) throw DataLayerError.of("InvalidInput", "emoji is required");
    const target = this.timelines.get(roomId)?.find((e) => e.id === eventId);
    if (!target) throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`);
    const existing = target.reactions.find((r) => r.emoji === emoji);
    if (existing) {
      if (!existing.reactedByMe) {
        existing.userIds.push(session.userId);
        existing.count += 1;
        existing.reactedByMe = true;
      }
    } else {
      target.reactions.push({ emoji, count: 1, userIds: [session.userId], reactedByMe: true });
    }
    this.emitReaction(roomId, eventId, target, emoji);
  }

  async removeReaction(roomId: string, eventId: string, emoji: string): Promise<void> {
    const session = this.requireSession();
    if (!emoji.trim()) throw DataLayerError.of("InvalidInput", "emoji is required");
    const target = this.timelines.get(roomId)?.find((e) => e.id === eventId);
    if (!target) throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`);
    const idx = target.reactions.findIndex((r) => r.emoji === emoji);
    const r = idx >= 0 ? target.reactions[idx] : undefined;
    if (r) {
      r.userIds = r.userIds.filter((u) => u !== session.userId);
      r.count = Math.max(0, r.count - 1);
      r.reactedByMe = false;
      if (r.count === 0) target.reactions.splice(idx, 1);
    }
    this.emitReaction(roomId, eventId, target, emoji);
  }

  /**
   * Emit a `timeline.reaction` for the current aggregated state of `(eventId,
   * emoji)`. When the emoji was just removed and has no users left, the DTO
   * reports `count: 0` so consumers can drop the pill — mirroring what the web
   * data layer's bridge emits.
   */
  private emitReaction(roomId: string, eventId: string, target: EventDTO, emoji: string): void {
    const reaction = target.reactions.find((r) => r.emoji === emoji) ?? {
      emoji,
      count: 0,
      userIds: [],
      reactedByMe: false,
    };
    this.emit({ type: "timeline.reaction", roomId, eventId, reaction: { ...reaction } });
  }

  async markRead(
    roomId: string,
    eventId: string,
    options?: { receiptType?: "read" | "read.private" },
  ): Promise<void> {
    this.requireSession();
    const room = this.rooms.get(roomId);
    if (!room) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    // Require the event to exist in the room, matching the Web layer (which
    // resolves it via findEventById). Without this the two layers diverge on
    // an unknown event id.
    if (!this.timelines.get(roomId)?.some((e) => e.id === eventId)) {
      throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`);
    }
    const receiptType = options?.receiptType ?? "read";
    this.receiptCalls.push({ roomId, eventId, receiptType });
    room.unread = { total: 0, highlight: 0, notification: 0 };
    this.readUpTo.set(roomId, eventId);
    // Emit so the central router invalidates the room list and the badge clears.
    // (The Web layer gets this for free via the SDK's Receipt → room.updated.)
    this.emit({ type: "room.updated", roomId: room.id });
  }

  // ─── Search ────────────────────────────────────────────────────────────

  async search(
    query: SearchQueryDTO,
    cursor: string | null,
    limit: number,
  ): Promise<Page<SearchHitDTO>> {
    this.requireSession();
    requirePositiveLimit(limit);
    // Parse the shared query language: free text + `from:`/`before:`/`after:`/
    // `type:`/`has:` event filters, plus `in:`/`in-space:` room scoping (resolved
    // below). (The Web layer applies the same language in its own slice.)
    const ast = parseSearchQuery(query.raw);
    if (isEmptyQuery(ast)) return { items: [] };
    // Resolve `in:`/`in-space:` to the set of room ids they allow (null = no such
    // filter), then narrow further for a space-kind scope (the space's direct
    // children — the `in-space:` operator's semantics). An empty set means the
    // scope/filters named nothing we know → no results (never a silent match-all).
    const allowedRoomIds = this.applySpaceScope(query.scope, this.resolveSearchScope(ast));
    if (allowedRoomIds !== null && allowedRoomIds.size === 0) return { items: [] };
    const roomScope = query.scope.kind === "room" ? query.scope.id : null;
    const exact = this.scanTimelines(ast, roomScope, allowedRoomIds, matchesText, false);
    // A text query that found nothing exactly falls back to typo-tolerant
    // matching over the same loaded messages, so a misspelled term ("buget")
    // still surfaces "budget". Hits are flagged `fuzzy` so the UI can label them.
    if (exact.length === 0 && searchNeedle(ast) !== "") {
      const fuzzy = this.scanTimelines(ast, roomScope, allowedRoomIds, fuzzyMatchesText, true);
      return paginate(fuzzy, cursor, limit);
    }
    return paginate(exact, cursor, limit);
  }

  /**
   * Scan the in-memory timelines for hits, applying `textMatches` (exact or
   * fuzzy) plus the event-level filters within the room scope. `fuzzy` only tags
   * the returned hits — the matching is whatever `textMatches` does.
   */
  private scanTimelines(
    ast: SearchQueryAST,
    roomScope: string | null,
    allowedRoomIds: Set<string> | null,
    textMatches: (body: string, ast: SearchQueryAST) => boolean,
    fuzzy: boolean,
  ): SearchHitDTO[] {
    const hits: SearchHitDTO[] = [];
    for (const [roomId, events] of this.timelines) {
      if (roomScope !== null && roomScope !== roomId) continue;
      if (allowedRoomIds !== null && !allowedRoomIds.has(roomId)) continue;
      const room = this.rooms.get(roomId);
      if (!room) continue;
      for (const event of events) {
        // The mock indexes text bodies; non-text content has no searchable body.
        if (event.content.kind !== "text") continue;
        const candidate = {
          senderId: event.senderId,
          ts: event.ts,
          body: event.content.plain,
          msgType: "m.text",
        };
        if (!textMatches(candidate.body, ast) || !matchesFilters(candidate, ast)) continue;
        hits.push({
          eventId: event.id,
          roomId,
          roomName: room.name,
          senderId: event.senderId,
          senderDisplayName: event.senderDisplayName,
          ts: event.ts,
          snippet: event.content.plain,
          msgType: "m.room.message",
          hasAttachment: false,
          encryptedNoKeys: false,
          ...(fuzzy ? { fuzzy: true } : {}),
        });
      }
    }
    return hits;
  }

  /**
   * Resolve a query's `in:` (rooms) and `in-space:` (spaces) filters to the set
   * of room ids they allow, or `null` when neither is present (no scoping).
   * Within an operator, multiple values are OR'd; across operators they're AND'd
   * (filters combine with AND) — so `in:HR in-space:Engineering` matches HR only
   * if HR is a room of Engineering. `in:` matches a known room by
   * id/name/canonical-alias; `in-space:` matches a space the same way and
   * contributes its direct child rooms.
   */
  /**
   * Narrow the search allow-set for a space-kind scope: the space's DIRECT
   * child rooms (identical semantics to the `in-space:` operator), intersected
   * with any operator-derived set. An unknown space — or one with no chat
   * children — yields an empty set (no results), never a silent
   * widen-to-global. Non-space scopes pass through unchanged. (Web parity.)
   */
  private applySpaceScope(
    scope: SearchQueryDTO["scope"],
    allowed: Set<string> | null,
  ): Set<string> | null {
    if (scope.kind !== "space") return allowed;
    const children = new Set<string>();
    for (const child of this.spaceChildren.get(scope.id) ?? []) {
      if (child.kind === "room") children.add(child.id);
    }
    if (allowed === null) return children;
    return new Set([...children].filter((id) => allowed.has(id)));
  }

  private resolveSearchScope(ast: SearchQueryAST): Set<string> | null {
    if (ast.rooms.length === 0 && ast.spaces.length === 0) return null;

    // `in:` → rooms matching any value (OR within the operator).
    let byRoom: Set<string> | null = null;
    if (ast.rooms.length > 0) {
      byRoom = new Set<string>();
      for (const room of this.rooms.values()) {
        const ref = {
          id: room.id,
          name: room.name,
          ...(room.canonicalAlias !== undefined ? { alias: room.canonicalAlias } : {}),
        };
        if (ast.rooms.some((value) => roomMatchesRef(ref, value))) byRoom.add(room.id);
      }
    }

    // `in-space:` → the matching spaces' direct child rooms (OR within the operator).
    let bySpace: Set<string> | null = null;
    if (ast.spaces.length > 0) {
      bySpace = new Set<string>();
      for (const [spaceId, children] of this.spaceChildren) {
        const space = this.spaces.get(spaceId);
        if (space === undefined) continue;
        if (ast.spaces.some((value) => roomMatchesRef({ id: space.id, name: space.name }, value))) {
          for (const child of children) {
            if (child.kind === "room") bySpace.add(child.id);
          }
        }
      }
    }

    // AND across operators: a room must satisfy every present operator.
    if (byRoom !== null && bySpace !== null) {
      const inSpace = bySpace;
      return new Set([...byRoom].filter((id) => inSpace.has(id)));
    }
    return byRoom ?? bySpace ?? new Set<string>();
  }

  // ─── Admin ─────────────────────────────────────────────────────────────

  async listMembers(
    roomId: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<MemberDTO>> {
    this.requireSession();
    // A Space is a room — its members live under the same id (seeded at create,
    // grown by inviteUser), so resolve spaces here too.
    if (!this.rooms.has(roomId) && !this.spaces.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    return paginate(this.members.get(roomId) ?? [], cursor, limit);
  }

  async listBannedMembers(
    roomId: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<MemberDTO>> {
    this.requireSession();
    if (!this.rooms.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    return paginate(this.bannedByRoom.get(roomId) ?? [], cursor, limit);
  }

  async getPowerLevels(roomId: string): Promise<PowerLevelsDTO> {
    this.requireSession();
    const pl = this.powerLevels.get(roomId);
    if (!pl) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    // Copied, not handed out by reference. Returning the live record let a
    // caller mutate this layer's internal state, and made "read before, mutate,
    // read after" comparisons alias the same object — so a test that captured
    // `before` was really re-reading `after` and could not fail.
    return { ...pl, events: { ...pl.events }, users: { ...pl.users } };
  }

  // ─── Boards ────────────────────────────────────────────────────────────

  async listBoardEvents(roomId: string): Promise<BoardStateEventDTO[]> {
    this.requireSession();
    const byBoard = this.boardEvents.get(roomId);
    if (!byBoard) return [];
    // Re-parsed on the way out, matching the real adapters: callers get a fresh
    // object, so mutating a listed board cannot change what the next read
    // returns.
    const out: BoardStateEventDTO[] = [];
    for (const [boardId, stored] of byBoard) {
      // The id predicate belongs on the READ path too, not only on write.
      // Another client can put a blank state key straight into room state, and
      // the real adapters discard it — an in-memory layer that surfaced it
      // would make the fake disagree with both platforms it stands in for.
      if (!isValidBoardId(boardId)) continue;
      const content = parseBoardEventContent(stored);
      if (content) out.push({ boardId, content });
    }
    return out;
  }

  async putBoardEvent(
    roomId: string,
    boardId: string,
    content: BoardEventContentDTO,
  ): Promise<void> {
    this.requireSession();
    if (!isValidBoardId(boardId)) {
      throw DataLayerError.of("InvalidInput", "A board id is required");
    }
    // Parsed on the way IN as well as out. Two things fall out: malformed
    // runtime input is refused here rather than accepted by TypeScript and then
    // rejected by Tauri's serde, and the stored value is a copy — otherwise a
    // caller mutating the object it passed would silently change stored state
    // with no event emitted.
    const parsed = parseBoardEventContent(content);
    if (!parsed) throw DataLayerError.of("InvalidInput", "Malformed board content");
    const byBoard = this.boardEvents.get(roomId) ?? new Map<string, BoardEventContentDTO>();
    byBoard.set(boardId, parsed);
    this.boardEvents.set(roomId, byBoard);
    // Structural, so no `changed` field. This is what makes an open board list
    // refresh; a silent state write leaves every client stale.
    this.emit({ type: "room.updated", roomId });
  }

  // ─── Workspace (CryptPad) documents ────────────────────────────────────────
  // Documents are USER-OWNED and live in gateway custody, so none of this is
  // room-scoped and none of it requires an encrypted room. The fake mirrors the
  // gateway's authorization rules closely enough to unit-test the UI against them.

  private ownedDocs(): WorkspaceDocDTO[] {
    const me = this.requireSession().userId;
    return [...this.workspaceDocs.values()].filter(
      (d) => d.owner === me && d.lifecycle !== "deleted",
    );
  }

  /** The fake's grade. `null` for no access, mirroring the gateway's evaluation. */
  /** Mirrors the gateway's SHA-256 hashing, in the one line the fake needs of it. */
  private hashShareToken(token: string): string {
    let h = 0;
    for (let i = 0; i < token.length; i += 1) h = (Math.imul(31, h) + token.charCodeAt(i)) | 0;
    return `h:${String(h)}`;
  }

  private gradeDoc(doc: WorkspaceDocDTO, shareToken?: string): WorkspaceCapability | null {
    const me = this.requireSession().userId;
    if (doc.owner === me) return "edit";
    const domain = me.slice(me.indexOf(":") + 1);
    let best: WorkspaceCapability | null = null;
    const raise = (c: WorkspaceCapability): void => {
      if (best === null || (best === "view" && c === "edit")) best = c;
    };
    for (const row of this.workspaceAcl.get(doc.docId) ?? []) {
      const p = row.principal;
      if (p.kind === "user" && p.value === me) raise(row.capability);
      else if (p.kind === "domain" && p.value === domain) raise(row.capability);
      else if (
        p.kind === "link" &&
        shareToken !== undefined &&
        p.value === this.hashShareToken(shareToken)
      ) {
        // Matches the gateway: the ROW holds a hash, so a database read hands out
        // no working links. A fake that compared raw tokens would let UI tests pass
        // against behaviour the real gateway does not have.
        if (p.domain === undefined || p.domain === domain) raise(row.capability);
      } else if (
        (p.kind === "room" || p.kind === "space") &&
        this.memberships.get(p.value)?.get(me) === "join"
      ) {
        raise(row.capability);
      } else if (p.kind === "idp-group" && (this.workspaceGroups.get(me) ?? []).includes(p.value)) {
        raise(row.capability);
      }
    }
    return best;
  }

  async listWorkspaceDocs(): Promise<WorkspaceDocDTO[]> {
    this.requireSession();
    const owned = this.ownedDocs();
    const shared = [...this.workspaceDocs.values()].filter(
      (d) => d.lifecycle !== "deleted" && !owned.includes(d) && this.gradeDoc(d) !== null,
    );
    return [...owned, ...shared];
  }

  async listWorkspaceDocsForRoom(roomId: string): Promise<WorkspaceDocDTO[]> {
    this.requireSession();
    if (!this.rooms.has(roomId)) throw DataLayerError.of("NotFound", "Room not found");
    // A room's document list is for that room's MEMBERS, mirroring the gateway.
    // Without this a caller who can see a document another way could learn it is
    // shared into a room they are not in — an association oracle over room metadata.
    const me = this.requireSession().userId;
    if (this.memberships.get(roomId)?.get(me) !== "join") {
      throw DataLayerError.of("Forbidden", "You are not a member of this room");
    }
    // Shared into this room AND visible to this caller. The gateway evaluates both;
    // a fake that checked only the first would show a member documents they cannot open.
    return [...this.workspaceDocs.values()].filter((d) => {
      if (d.lifecycle === "deleted") return false;
      const rows = this.workspaceAcl.get(d.docId) ?? [];
      const inRoom = rows.some(
        (r) =>
          (r.principal.kind === "room" || r.principal.kind === "space") &&
          r.principal.value === roomId,
      );
      return inRoom && this.gradeDoc(d) !== null;
    });
  }

  async createWorkspaceDoc(
    kind: WorkspaceDocKind,
    title: string,
    sessionKey: string,
  ): Promise<WorkspaceDocDTO> {
    const session = this.requireSession();
    if (title.trim() === "") throw DataLayerError.of("InvalidInput", "A title is required");
    const docId = `doc-${String(this.workspaceDocs.size + 1)}`;
    const doc: WorkspaceDocDTO = {
      docId,
      kind,
      title,
      lifecycle: "active",
      owner: session.userId,
      updatedAt: Date.now(),
    };
    this.workspaceDocs.set(docId, doc);
    this.workspaceKeys.set(docId, sessionKey);
    this.emit({ type: "workspace.updated" });
    return doc;
  }

  async openWorkspaceDoc(docId: string, shareToken?: string): Promise<WorkspaceDocContentDTO> {
    this.requireSession();
    const doc = this.workspaceDocs.get(docId);
    if (doc === undefined || doc.lifecycle === "deleted") {
      throw DataLayerError.of("NotFound", "Document not found");
    }
    const capability = this.gradeDoc(doc, shareToken);
    if (capability === null) {
      throw DataLayerError.of("Forbidden", "You don't have access to this document");
    }
    return {
      docId,
      title: doc.title,
      kind: doc.kind,
      capability,
      sessionKey: this.workspaceKeys.get(docId) ?? null,
      content: this.workspaceContent.get(docId) ?? null,
    };
  }

  async saveWorkspaceDoc(docId: string, content: Uint8Array, shareToken?: string): Promise<void> {
    this.requireSession();
    const doc = this.workspaceDocs.get(docId);
    if (doc === undefined || doc.lifecycle === "deleted") {
      throw DataLayerError.of("NotFound", "Document not found");
    }
    // Re-graded on EVERY write, exactly as the gateway does: a revoked client must
    // not keep saving from an editor it already has open.
    if (this.gradeDoc(doc, shareToken) !== "edit") {
      throw DataLayerError.of("Forbidden", "You don't have permission to edit this document");
    }
    this.workspaceContent.set(docId, content);
    this.workspaceDocs.set(docId, { ...doc, updatedAt: Date.now() });
    this.emit({ type: "workspace.updated" });
  }

  async setWorkspaceSessionKey(
    docId: string,
    key: string,
    previous: string | null,
  ): Promise<string> {
    this.requireSession();
    const doc = this.workspaceDocs.get(docId);
    if (doc === undefined) throw DataLayerError.of("NotFound", "Document not found");
    if (this.gradeDoc(doc) !== "edit") {
      throw DataLayerError.of("Forbidden", "You don't have permission to edit this document");
    }
    const current = this.workspaceKeys.get(docId) ?? null;
    const unset = current === null || current === "";
    if (previous === null ? unset : current === previous) {
      this.workspaceKeys.set(docId, key);
      return key;
    }
    // Another client won the cold-open race; adopt its key rather than overwrite.
    return current ?? key;
  }

  private requireOwnedDoc(docId: string): WorkspaceDocDTO {
    const session = this.requireSession();
    const doc = this.workspaceDocs.get(docId);
    if (doc === undefined) throw DataLayerError.of("NotFound", "Document not found");
    if (doc.owner !== session.userId) {
      throw DataLayerError.of("Forbidden", "Only the owner can change this document");
    }
    return doc;
  }

  async renameWorkspaceDoc(docId: string, title: string): Promise<void> {
    const doc = this.requireOwnedDoc(docId);
    if (title.trim() === "") throw DataLayerError.of("InvalidInput", "A title is required");
    this.workspaceDocs.set(docId, { ...doc, title: title.trim(), updatedAt: Date.now() });
    this.emit({ type: "workspace.updated" });
  }

  async setWorkspaceDocLifecycle(docId: string, lifecycle: "active" | "archived"): Promise<void> {
    const doc = this.requireOwnedDoc(docId);
    this.workspaceDocs.set(docId, { ...doc, lifecycle, updatedAt: Date.now() });
    this.emit({ type: "workspace.updated" });
  }

  async listWorkspaceAcl(docId: string): Promise<WorkspaceAclEntryDTO[]> {
    const session = this.requireSession();
    const doc = this.workspaceDocs.get(docId);
    if (doc === undefined) throw DataLayerError.of("NotFound", "Document not found");
    if (doc.owner !== session.userId) {
      throw DataLayerError.of("Forbidden", "Only the owner can see who a document is shared with");
    }
    return this.workspaceAcl.get(docId) ?? [];
  }

  async grantWorkspaceAccess(
    docId: string,
    principal: WorkspacePrincipalDTO,
    capability: WorkspaceCapability,
  ): Promise<WorkspaceGrantResultDTO> {
    const session = this.requireSession();
    const doc = this.workspaceDocs.get(docId);
    if (doc === undefined) throw DataLayerError.of("NotFound", "Document not found");
    // Owner-only: an `edit` grant must not let a grantee re-share.
    if (doc.owner !== session.userId) {
      throw DataLayerError.of("Forbidden", "Only the owner can share this document");
    }
    // A group NAME is refused, mirroring the gateway — group names are mutable and
    // an identifier used in authorization has to be immutable.
    if (principal.kind === "idp-group" && !/^[0-9a-f-]{36}$/i.test(principal.value)) {
      throw DataLayerError.of("InvalidInput", "A group must be identified by its id, not its name");
    }
    // A link grants VIEW only, mirroring the gateway: an edit link would have to
    // carry its token on every save, widening where the secret travels.
    if (principal.kind === "link" && capability === "edit") {
      throw DataLayerError.of("InvalidInput", "A link can only grant view access");
    }
    // Mint the token here, store only its hash, and return the token ONCE — the
    // gateway's contract. The caller never supplies a link's value on grant.
    let stored = principal;
    let minted: string | undefined;
    if (principal.kind === "link") {
      minted = `tok-${String(this.workspaceAcl.size)}-${String(Date.now())}`;
      stored = { ...principal, value: this.hashShareToken(minted) };
    }
    const rows = (this.workspaceAcl.get(docId) ?? []).filter(
      (r) => !(r.principal.kind === stored.kind && r.principal.value === stored.value),
    );
    rows.push({ principal: stored, capability });
    this.workspaceAcl.set(docId, rows);
    this.emit({ type: "workspace.updated" });
    return {
      granted: stored.kind,
      capability,
      ...(minted === undefined ? {} : { shareToken: minted }),
    };
  }

  async revokeWorkspaceAccess(docId: string, principal: WorkspacePrincipalDTO): Promise<void> {
    const session = this.requireSession();
    const doc = this.workspaceDocs.get(docId);
    if (doc === undefined) throw DataLayerError.of("NotFound", "Document not found");
    if (doc.owner !== session.userId) {
      throw DataLayerError.of("Forbidden", "Only the owner can change sharing");
    }
    this.workspaceAcl.set(
      docId,
      (this.workspaceAcl.get(docId) ?? []).filter(
        (r) => !(r.principal.kind === principal.kind && r.principal.value === principal.value),
      ),
    );
    this.emit({ type: "workspace.updated" });
  }

  async boardsEnabled(roomId: string, level: number, managerLevel?: number): Promise<boolean> {
    this.requireSession();
    const pl = this.powerLevels.get(roomId);
    // NotFound, never `false`. "Unknown room" and "not opted in" are different
    // answers, and collapsing them would show an enable button for a room that
    // does not exist.
    if (!pl) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    // EXPLICIT entries only — no `state_default` fallback. Falling back answers
    // "may this level write?", which is a permission question, not "has this
    // room opted in?". A fresh room happens to require 50 for any state event,
    // so a level-50 policy would read as already enabled.
    return (
      BOARD_EVENT_TYPES.every((type) => levelEntry(pl.events, type) === level) &&
      // The ceremony overrides are part of what "enabled" means now; a room
      // provisioned before they existed reads as needing setup again, which
      // re-offers the enable action — the migration path. Matches the real
      // adapters.
      Object.entries(ceremonyOverrides(managerLevel)).every(
        ([type, value]) => levelEntry(pl.events, type) === value,
      )
    );
  }

  async enableBoards(roomId: string, level: number, managerLevel?: number): Promise<void> {
    this.requireSession();
    const pl = this.powerLevels.get(roomId);
    if (!pl) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    // Merged, never reconstructed: the rest of this event carries the room's
    // whole moderation model. Both board types, at the deployment's threshold —
    // provisioning at `users_default` would let any member write board state
    // however restrictive the deployment's own policy is.
    const granted = {
      ...Object.fromEntries(BOARD_EVENT_TYPES.map((type) => [type, level])),
      // The ceremony overrides ride the SAME opt-in act, matching the real
      // adapters: votes are state events every participant must be able to
      // write, and no later actor has the authority to apply the overrides.
      // The session record lands at the deployment's manager threshold.
      ...ceremonyOverrides(managerLevel),
    };
    pl.events = { ...pl.events, ...granted };
    this.emit({ type: "room.updated", roomId, changed: "permissions" });
  }

  async listBoardComments(roomId: string): Promise<BoardCommentHistoryDTO> {
    this.requireSession();
    // A copy per call, and the POINT copied too. A shallow content spread
    // leaves `point` aliased to stored state, so a caller writing to a listed
    // comment's pin moves it for every later read — and only here, which is
    // worse than doing it everywhere: the fake would disagree with both real
    // adapters.
    const comments = (this.boardComments.get(roomId) ?? []).map((event) => ({
      ...event,
      content: {
        ...event.content,
        ...(event.content.point === undefined
          ? {}
          : { point: { x: event.content.point.x, y: event.content.point.y } }),
      },
    }));
    // Everything this layer will ever have is in memory, so its answer always
    // reaches the start of the history. Nothing to page.
    return { comments, complete: true, canExtend: false };
  }

  async loadOlderBoardComments(roomId: string): Promise<BoardCommentHistoryDTO> {
    // Already whole, so this is the same answer — which is what the port asks
    // for once the start is reached, rather than a refusal.
    return this.listBoardComments(roomId);
  }

  async sendBoardComment(roomId: string, content: BoardCommentContentDTO): Promise<string> {
    const session = this.requireSession();
    if (!this.rooms.has(roomId)) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    // Parsed on the way IN as well as out, exactly like putBoardEvent: what is
    // stored is a normalised copy, and a shape Tauri's serde would refuse is
    // refused here too.
    const parsed = parseBoardCommentContent(boardCommentWire(content));
    if (!parsed) throw DataLayerError.of("InvalidInput", "Malformed comment content");
    this.commentSeq += 1;
    const eventId = `$c${String(this.commentSeq)}:mock`;
    const existing = this.boardComments.get(roomId) ?? [];
    existing.push({ eventId, sender: session.userId, ts: this.commentSeq, content: parsed });
    this.boardComments.set(roomId, existing);
    // Its OWN kind. "activity" would make it invisible to the only consumer
    // that wants it; structural would re-derive the room's whole state surface
    // once per comment.
    this.emit({ type: "room.updated", roomId, changed: "comments" });
    return eventId;
  }

  async listBoardThumbnails(roomId: string): Promise<BoardThumbnailEventDTO[]> {
    this.requireSession();
    const byBoard = this.boardThumbnails.get(roomId);
    if (!byBoard) return [];
    const out: BoardThumbnailEventDTO[] = [];
    for (const [boardId, stored] of byBoard) {
      if (!isValidBoardId(boardId)) continue;
      const content = parseBoardThumbnailContent(stored);
      if (content) out.push({ boardId, content });
    }
    return out;
  }

  async putBoardThumbnail(
    roomId: string,
    boardId: string,
    content: BoardThumbnailContentDTO,
  ): Promise<void> {
    this.requireSession();
    if (!isValidBoardId(boardId)) {
      throw DataLayerError.of("InvalidInput", "A board id is required");
    }
    const parsed = parseBoardThumbnailContent(content);
    if (!parsed) throw DataLayerError.of("InvalidInput", "Malformed thumbnail content");
    const byBoard = this.boardThumbnails.get(roomId) ?? new Map<string, BoardThumbnailContentDTO>();
    byBoard.set(boardId, parsed);
    this.boardThumbnails.set(roomId, byBoard);
    this.emit({ type: "room.updated", roomId });
  }

  async boardSyncTicket(boardId: string): Promise<string> {
    // Parsed before the session check, matching the other layers: a malformed id
    // is malformed whatever else is true, and answering `NotAuthenticated` for it
    // when signed out would disagree with what web says for the same input.
    const roomId = scopeOf(boardId);
    if (roomId === null) throw DataLayerError.of("InvalidInput", `Not a board id: ${boardId}`);
    this.requireSession();
    if (!this.rooms.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    switch (this.boardSyncOutcomes.get(boardId) ?? this.boardSyncOutcomes.get("*") ?? "granted") {
      case "refused":
        throw DataLayerError.of("Forbidden", "You cannot open that board");
      case "deleted":
        // Terminal, like the relay's 410: a caller acts on a recoverable error by
        // asking again, and a deletion is not going to stop being one.
        throw DataLayerError.of("NotFound", "That board was deleted");
      case "unavailable":
        throw DataLayerError.of("NetworkError", "Couldn't reach the board sync service", {
          recoverable: true,
        });
      default:
        break;
    }
    // DETERMINISTIC, so a test can assert on a value rather than on a shape —
    // and so a caller that accidentally caches one is caught by the relay
    // refusing a spent ticket rather than by a random string happening to differ.
    return `in-memory-ticket:${boardId}`;
  }

  async designTicket(boardId: string): Promise<DesignTicket> {
    // Same guards as boardSyncTicket, and the same refusal outcomes, so a test
    // drives both the same way. The target is deterministic — a design board's
    // file/page/team, which the gateway derives server-side.
    const roomId = scopeOf(boardId);
    if (roomId === null) throw DataLayerError.of("InvalidInput", `Not a board id: ${boardId}`);
    this.requireSession();
    if (!this.rooms.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    switch (this.boardSyncOutcomes.get(boardId) ?? this.boardSyncOutcomes.get("*") ?? "granted") {
      case "refused":
        throw DataLayerError.of("Forbidden", "You cannot open that board");
      case "deleted":
        throw DataLayerError.of("NotFound", "That board was deleted");
      case "unavailable":
        throw DataLayerError.of("NetworkError", "Couldn't reach the design service", {
          recoverable: true,
        });
      default:
        break;
    }
    return {
      ticket: `in-memory-design-ticket:${boardId}`,
      // Far future: a fake never renews on time alone, and the relay/gateway
      // catches a spent ticket, not a random string.
      expiresAt: 2_000_000_000_000,
      target: {
        fileId: `in-memory-file:${boardId}`,
        pageId: `in-memory-page:${boardId}`,
        teamId: `in-memory-team:${roomId}`,
      },
    };
  }

  async boardSyncUrl(): Promise<string | null> {
    // "Derive from the page" — there is no relay behind this layer, and a test
    // that needs one injects an engine rather than a URL.
    return null;
  }

  async canEnableBoards(roomId: string, level: number, managerLevel?: number): Promise<boolean> {
    this.requireSession();
    const pl = this.powerLevels.get(roomId);
    if (!pl) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    // Read from the DTO, which carries the room's own `state_default` — a
    // hardcoded 50 disagreed with both real adapters in exactly the rooms that
    // move the bar.
    const toSend = levelEntry(pl.events, POWER_LEVELS_EVENT) ?? pl.stateDefault;
    if (pl.ownLevel < toSend) return false;

    // Both the current and new value of the entry being changed must be within
    // the sender's level — see the room-version authorization rules.
    for (const type of BOARD_EVENT_TYPES) {
      const current = levelEntry(pl.events, type);
      if (current !== undefined && current > pl.ownLevel) return false;
    }
    // The ceremony overrides ship in the same enable write, under the same
    // rule, so a yes here must cover them too.
    for (const [type, value] of Object.entries(ceremonyOverrides(managerLevel))) {
      const current = levelEntry(pl.events, type);
      if (current !== undefined && current > pl.ownLevel) return false;
      if (value > pl.ownLevel) return false;
    }
    return level <= pl.ownLevel;
  }

  async getMembership(roomId: string, userId: string): Promise<string | null> {
    this.requireSession();
    // NotFound, never null — same rule as boardsEnabled. "Unknown room" and
    // "no membership recorded" are different answers, and collapsing them
    // would offer re-provisioning into a room that does not exist. A Space is
    // a room, so both stores resolve here (like listMembers).
    if (!this.rooms.has(roomId) && !this.spaces.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    const recorded = this.memberships.get(roomId)?.get(userId);
    if (recorded !== undefined) return recorded;
    // The mutation paths keep coherent: a user banMember moved into the banned
    // set reads as banned here, or this fake would disagree with itself — banned
    // through one method, unrecorded through the other.
    if (this.bannedByRoom.get(roomId)?.some((member) => member.userId === userId)) return "ban";
    // Members grown by mutation paths (createRoom, inviteUser's permissive
    // mock) live only in the joined list; presence there IS a join record.
    // Anyone else has no membership event, which is null — the answer the
    // boards UI acts on by offering re-provisioning.
    return (this.members.get(roomId) ?? []).some((m) => m.userId === userId) ? "join" : null;
  }

  async setPowerLevel(roomId: string, userId: string, level: number): Promise<void> {
    this.requireSession();
    const pl = this.powerLevels.get(roomId);
    if (!pl) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    if (pl.ownLevel < 100) {
      throw DataLayerError.of("Forbidden", "Insufficient power level to change roles");
    }
    pl.users[userId] = level;
    // Reflect the new level on the stored member so listMembers returns the
    // updated role/powerLevel (the Web layer derives both from the same SDK
    // state). Without this the panel would show a stale role.
    const target = this.members.get(roomId)?.find((m) => m.userId === userId);
    if (target) {
      target.powerLevel = level;
      target.role = roleForLevel(level);
    }
    // Classified as a permission change, so a consumer gating on capabilities
    // fails closed here rather than holding a stale grant. The Web layer gets
    // the same classification from the SDK's `m.room.power_levels` state event.
    this.emit({ type: "room.updated", roomId, changed: "permissions" });
  }

  async setInvitePowerLevel(roomId: string, level: number): Promise<void> {
    this.requireSession();
    const pl = this.powerLevels.get(roomId);
    if (!pl) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    // The same TWO checks a homeserver applies (and canSetInvitePolicy mirrors
    // in the UI): the power to send `m.room.power_levels`, AND both the current
    // and new `invite` values within our own level. Checking only the first
    // would let this fake accept a write the real thing refuses — a moderator
    // opening an admins-only room to everyone.
    const toSend = levelEntry(pl.events, POWER_LEVELS_EVENT) ?? pl.stateDefault;
    if (pl.ownLevel < toSend || pl.invite > pl.ownLevel || level > pl.ownLevel) {
      throw DataLayerError.of("Forbidden", "Insufficient power level to change who can invite", {
        context: { required: toSend, have: pl.ownLevel },
      });
    }
    // Mutated in place, never rebuilt: this record carries the room's whole
    // moderation model, and getPowerLevels hands out a copy of it.
    pl.invite = level;
    this.emit({ type: "room.updated", roomId, changed: "permissions" });
  }

  async inviteUser(roomId: string, userId: string): Promise<void> {
    const session = this.requireSession();
    const trimmed = userId.trim();
    if (!trimmed) throw DataLayerError.of("InvalidInput", "A user id is required");
    const target = qualifyUserId(trimmed, domainOf(session.userId));
    const room = this.rooms.get(roomId);
    const space = this.spaces.get(roomId);
    if (!room && !space) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    // The homeserver ENFORCES `m.room.power_levels.invite`, so this fake has to
    // as well — otherwise the UI's invite gate could be wrong in every test and
    // nothing would catch it. A room with no power levels recorded is the spec
    // default (invite 0, everyone at 0), which permits the invite; that is the
    // permissive behaviour every existing caller already relies on.
    const pl = this.powerLevels.get(roomId);
    if (pl && pl.ownLevel < pl.invite) {
      throw DataLayerError.of("Forbidden", "Insufficient power level to invite", {
        context: { required: pl.invite, have: pl.ownLevel },
      });
    }
    // Otherwise permissive: record the invitee as a member (deduped). Everything
    // beyond the invite level — unknown users, server policy — stays the real
    // homeserver's business.
    const members = this.members.get(roomId) ?? [];
    // The user's EFFECTIVE state, read before this call changes anything: the
    // explicit record wins, else presence in the joined list is a join, else a
    // ban entry is a ban. List presence alone cannot decide the transition —
    // the permissive mock lists invitees and seeded leavers alike, and a user
    // who left CAN be re-invited on a real homeserver.
    const held = this.memberships.get(roomId)?.get(target);
    const inList = members.some((m) => m.userId === target);
    const bannedHere = this.bannedByRoom.get(roomId)?.some((m) => m.userId === target) ?? false;
    const effective = held ?? (inList ? "join" : bannedHere ? "ban" : null);

    // ONE gate for both effects. A current join is a server-side no-op and a ban
    // a rejection until unbanned — and a refused invite must change neither the
    // record nor the list, or listMembers shows a user getMembership and
    // listBannedMembers both call banned.
    if (effective !== "join" && effective !== "ban") {
      if (!inList) {
        members.push({
          userId: target,
          displayName: target,
          powerLevel: 0,
          role: "member",
          presence: "offline",
        });
        this.members.set(roomId, members);
      }
      this.recordMembership(roomId, target, "invite");
    }
    if (room) this.emit({ type: "room.updated", roomId: room.id });
    else if (space) this.emitSpaceUpdated(space);
  }

  async kickMember(roomId: string, userId: string, _reason: string | null): Promise<void> {
    this.requireModPower(roomId, 50);
    this.removeMember(roomId, userId);
    this.recordMembership(roomId, userId, "leave");
    this.emitRoomUpdated(roomId);
  }

  async banMember(roomId: string, userId: string, _reason: string | null): Promise<void> {
    this.requireModPower(roomId, 100);
    // Capture the member (for its display name) before removing it, then update
    // the joined + banned lists and emit ONCE — so a room.updated subscriber that
    // refetches listBannedMembers sees the newly-banned user, not a stale list.
    const member = this.members.get(roomId)?.find((m) => m.userId === userId);
    this.removeMember(roomId, userId);
    const banned = this.bannedByRoom.get(roomId) ?? [];
    if (!banned.some((m) => m.userId === userId)) {
      banned.push(
        member ?? {
          userId,
          displayName: userId,
          powerLevel: 0,
          role: "member",
          presence: "offline",
        },
      );
      this.bannedByRoom.set(roomId, banned);
    }
    this.recordMembership(roomId, userId, "ban");
    this.emitRoomUpdated(roomId);
  }

  async unbanMember(roomId: string, userId: string): Promise<void> {
    this.requireModPower(roomId, 100);
    const banned = this.bannedByRoom.get(roomId);
    const wasBanned = banned?.some((m) => m.userId === userId) ?? false;
    if (banned) {
      this.bannedByRoom.set(
        roomId,
        banned.filter((m) => m.userId !== userId),
      );
    }
    // Unbanned is LEFT, not absent — the ban's member event is replaced by a
    // leave. But only when a ban was actually removed: unbanning a joined user
    // is a server-side no-op, and recording leave for them would contradict the
    // members list this fake still shows them in.
    if (wasBanned) this.recordMembership(roomId, userId, "leave");
    this.emitRoomUpdated(roomId);
  }

  /**
   * Keep the explicit membership record in step with a mutation path.
   *
   * Without this the fake disagrees with itself: a user kicked through one
   * method reads as null through the other, while both real adapters answer
   * "leave" — and a test passing here fails against either of them.
   */
  private recordMembership(roomId: string, userId: string, membership: string): void {
    const states = this.memberships.get(roomId) ?? new Map<string, string>();
    states.set(userId, membership);
    this.memberships.set(roomId, states);
  }

  async redactEvent(roomId: string, eventId: string, reason: string | null): Promise<void> {
    this.requireSession();
    if (!this.rooms.has(roomId)) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    }
    return this.redactMessage(roomId, eventId, reason);
  }

  async getAuditLog(
    roomId: string | null,
    cursor: string | null,
    limit: number,
  ): Promise<Page<AuditEntryDTO>> {
    this.requireSession();
    const filtered =
      roomId === null ? this.auditLog : this.auditLog.filter((e) => e.target?.roomId === roomId);
    // Newest-first — the natural order for an audit viewer (parity with Web).
    return paginate([...filtered].reverse(), cursor, limit);
  }

  // ─── Push ──────────────────────────────────────────────────────────────

  forgeSession(): Promise<ForgeSession> {
    // Web-only tier (an embedded Forgejo behind the forge gateway); the seeded
    // in-memory layer has no forge to establish a session with.
    return Promise.reject(
      DataLayerError.of("Unsupported", "The forge is not available on this session"),
    );
  }

  async enablePush(): Promise<PushStatusDTO> {
    this.requireSession();
    this.pushState = {
      enabled: true,
      platform: this.pushState.platform,
      lastRegisteredAt: Date.now(),
    };
    return this.pushState;
  }

  async disablePush(): Promise<void> {
    this.requireSession();
    this.pushState = { enabled: false, platform: this.pushState.platform };
  }

  async pushStatus(): Promise<PushStatusDTO> {
    return this.pushState;
  }

  // ─── Runtime introspection ─────────────────────────────────────────────

  capabilities(): Capabilities {
    return this.caps;
  }

  // ─── Event subscriptions ───────────────────────────────────────────────

  subscribe<T extends DataLayerEvent["type"]>(
    type: T,
    handler: (e: EventByType<T>) => void,
  ): Unsubscribe {
    return this.events.subscribe(type, handler);
  }

  // ─── Internals ─────────────────────────────────────────────────────────

  private requireSession(): SessionDTO {
    if (!this.session) {
      throw DataLayerError.of("NotAuthenticated", "Not signed in");
    }
    return this.session;
  }

  /** Require a session + sufficient power level for a moderation action. */
  private requireModPower(roomId: string, requiredLevel: number): void {
    this.requireSession();
    const pl = this.powerLevels.get(roomId);
    if (!pl) throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`);
    if (pl.ownLevel < requiredLevel) {
      throw DataLayerError.of("Forbidden", "Insufficient power level for this action", {
        context: { required: requiredLevel, have: pl.ownLevel },
      });
    }
  }

  /** Drop a user from the room's joined-member list (no emit — caller emits). */
  private removeMember(roomId: string, userId: string): void {
    const list = this.members.get(roomId);
    if (list) {
      this.members.set(
        roomId,
        list.filter((m) => m.userId !== userId),
      );
    }
  }

  /**
   * Emit room.updated so the central router refreshes the room's list/members/
   * banned/power-level caches. Callers emit AFTER all state mutations so a
   * subscriber that refetches sees the new state, not a mid-update snapshot.
   */
  private emitRoomUpdated(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (room) {
      this.emit({ type: "room.updated", roomId: room.id });
      return;
    }
    // A Space is a room — member moderation (kick/ban/unban/setPowerLevel) on a
    // space must refresh its People list / power levels too.
    const space = this.spaces.get(roomId);
    if (space) this.emitSpaceUpdated(space);
  }
}

/** Throw `InvalidInput` if `limit` is not a positive integer. */
function requirePositiveLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw DataLayerError.of(
      "InvalidInput",
      `limit must be a positive integer (got ${String(limit)})`,
    );
  }
}

/** Case-insensitive name/alias/topic filter over a public directory list. */
function filterDirectory(entries: PublicRoomDTO[], query: string): PublicRoomDTO[] {
  const term = query.trim().toLowerCase();
  if (term === "") return entries;
  return entries.filter(
    (r) =>
      r.name.toLowerCase().includes(term) ||
      (r.alias?.toLowerCase().includes(term) ?? false) ||
      (r.topic?.toLowerCase().includes(term) ?? false),
  );
}

/** Validates the limit, then defers to the shared offset-cursor `paginate`. */
function paginate<T>(items: readonly T[], cursor: string | null, limit: number): Page<T> {
  requirePositiveLimit(limit);
  return paginatePage(items, cursor, limit);
}
