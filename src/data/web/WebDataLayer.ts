/* eslint-disable @typescript-eslint/require-await
   -- Like the InMemoryDataLayer, this implementation uses async-everywhere so
   -- the "Unsupported" stubs (and validation throws in the implemented
   -- methods) become Promise rejections rather than escaping past the
   -- MatrixDataLayer contract. The require-await rule does not add safety
   -- for an interface-conformance shape. */

import {
  AutoDiscovery,
  AutoDiscoveryAction,
  EventStatus,
  EventTimeline,
  EventType,
  JoinRule,
  Preset,
  ReceiptType,
  RelationType,
  RestrictedAllowType,
  RoomType,
  MemoryStore,
  Method,
  Visibility,
  createClient,
  type ICreateClientOpts,
  type ICreateRoomOpts,
  type IPublicRoomsChunkRoom,
  type LoginResponse,
  type MatrixClient,
  type Room,
} from "matrix-js-sdk";
// crypto-api isn't re-exported from the package root; deep-import the recovery-key
// decoder (the base58 recovery code → the raw 4S private key), the passphrase
// key-derivation helper (PBKDF2 from a 4S m.pbkdf2 descriptor), the isolation
// mode set explicitly at crypto init, and the shield enums for event authenticity.
import { decodeRecoveryKey, deriveRecoveryKeyFromPassphrase } from "matrix-js-sdk/lib/crypto-api";
import { passphraseStrength } from "../../lib/passphrase-strength";
import { validateSecretStorageDescriptor } from "./secret-storage-descriptor";
import type { AuditEntryDTO } from "@chat/contracts/audit";
import { scopeOf } from "@chat/contracts/boards/identity";
import type {
  Capabilities,
  DesignTicket,
  ForgeSession,
  MatrixDataLayer,
  Unsubscribe,
} from "@chat/contracts/data-layer";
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
import { paginate } from "../pagination";
import { AuditRecorder, type AuditRecord } from "./audit-recorder";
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
  BoardCommentEventDTO,
  BoardCommentHistoryDTO,
  BoardThumbnailContentDTO,
  BoardThumbnailEventDTO,
  WorkspaceDocDTO,
  WorkspaceDocKind,
  WorkspaceDocContentDTO,
  WorkspaceAclEntryDTO,
  WorkspacePrincipalDTO,
  WorkspaceCapability,
  WorkspaceGrantResultDTO,
} from "@chat/contracts/dtos/rooms";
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
import { DataLayerError } from "../errors";
import {
  BOARD_STATE_EVENT_TYPE,
  BOARD_COMMENT_EVENT_TYPE,
  BOARD_THUMBNAIL_EVENT_TYPE,
  STATE_DEFAULT_LEVEL,
} from "./board-state-event";
import {
  BOARD_EVENT_TYPES,
  ceremonyPowerLevelOverrides,
  isValidBoardId,
  parseBoardEventContent,
  boardCommentWire,
  isValidCommentTimestamp,
  parseBoardCommentContent,
  parseBoardThumbnailContent,
} from "@chat/contracts/boards/parse";
import { DEFAULT_BOARD_CAPABILITY_CONFIG } from "@chat/contracts/boards/capability";
import { DataLayerEmitter } from "../event-emitter";
import { CryptoStoreLocks, type CryptoLockHandle } from "./crypto-store-locks";
import { domainOf, localpartOf, qualifyRoomQuery, qualifyUserId } from "../../lib/matrix-ids";
import { eventToDto } from "./adapters/events";
import { bannedMembersToDtos, membersToDtos, powerLevelsToDto } from "./adapters/members";
import { ReactionCache, bundledAnnotations, reactionFromEvent } from "./adapters/reactions";
import { roomToDetailDto } from "./adapters/room-detail";
import { roomToDto, roomToInviteDto } from "./adapters/rooms";
import {
  type HierarchyRooms,
  hierarchyToSpaceRooms,
  isSpace,
  spaceChildRefs,
  spaceToDto,
} from "./adapters/spaces";
import { isNotFoundError } from "./matrix-error";
import { createQuietSdkLogger } from "./quiet-sdk-logger";
import { wireDmAutoAccept } from "./dm-auto-accept";
import { wireSdkEvents, lastTypingObservation, type CommentSignals } from "./sdk-event-bridge";
import type { Logger } from "../../lib/log";
import { isEncryptionReadyForRoom } from "../../lib/encryption";
import { createCommentHistory, type CommentHistory, type HeldComments } from "../comment-history";
import { crawlBoardComments } from "./crawl-comments";
import {
  clearPersistedDeviceId,
  readPersistedDeviceId,
  writePersistedDeviceId,
} from "../../lib/device-id";
import { WebSearchService } from "./web-search-service";
import { WebShieldTracker } from "./web-shield-tracker";
import { WebCryptoEngine } from "./web-crypto-engine";
import { dmInviterOf, isInvitedRoom, isJoinedRoom, readUpTo } from "./room-membership";
import {
  localPublicDirectoryItems,
  localSpaceChildDirectoryItems,
  mergePublicDirectoryItems,
  publicRoomMatchesTerm,
  publicRoomToDto,
} from "./directory-helpers";
import {
  classifySignOutDeviceError,
  looksLikeNetworkError,
  readDummyAuthSession,
  readUiaSession,
  translateActionError,
  translateAdminError,
  translateJoinError,
  translateSdkLoginError,
  translateSdkRegisterError,
} from "./sdk-errors";
import {
  createPublicRoomWithAlias,
  createRoomOrThrow,
  ensurePublicRoomAlias,
} from "./room-create-helpers";
import {
  type AdminRequestFn,
  type SynapseRoomsResponse,
  type SynapseUsersResponse,
} from "./admin-helpers";
import {
  createWorkspaceGatewayClient,
  type WorkspaceGatewayClient,
} from "../workspace-gateway-client";
import { normalizeUrl, parseDomain, requirePositiveLimit, unsupported } from "./web-utils";
import { minimalDmDto, minimalRoomDto, resolveBeforeIndex } from "./room-dto-helpers";

/**
 * Subset of `matrix-js-sdk`'s `createClient` that this layer relies on. Tests
 * substitute their own factory; production uses the real `createClient`.
 */
export type CreateClientFn = (opts: ICreateClientOpts) => MatrixClient;

/**
 * Same shape as `AutoDiscovery.findClientConfig`. Pulled out for DI. Lookups
 * into the returned object are `Partial`: any key may be absent at runtime
 * even though the SDK conventionally provides `m.homeserver`. The optional
 * shape makes the missing-entry defensive check a real type-level branch
 * rather than an "impossible" code path the linter flags.
 */
export type DiscoverFn = (
  domain: string,
) => Promise<Partial<Record<string, { state: AutoDiscoveryAction; base_url?: string }>>>;

/** Minimal shape of `GET /_matrix/client/v3/login` — the login-flows capability probe. */
export type LoginFlowsFn = (baseUrl: string) => Promise<{
  flows?: { type?: string; identity_providers?: { id?: string; name?: string }[] }[];
}>;

/** Default login-flows probe: unauthenticated GET against the discovered base URL. */
async function fetchLoginFlows(baseUrl: string): ReturnType<LoginFlowsFn> {
  const base = baseUrl.replace(/\/+$/, "");
  const resp = await fetch(`${base}/_matrix/client/v3/login`, {
    headers: { accept: "application/json" },
  });
  if (!resp.ok) throw new Error(`login-flows probe failed: HTTP ${String(resp.status)}`);
  return (await resp.json()) as Awaited<ReturnType<LoginFlowsFn>>;
}

export interface WebDataLayerOptions {
  /**
   * Where the board sync relay lives, without a trailing slash.
   *
   * Injected rather than read from the build environment: the same bundle is
   * served from more than one deployment, and a relay origin baked in at build
   * time is one that cannot be corrected without rebuilding. Defaults to a
   * same-origin path, which is how the deployment reverse-proxies it — so a
   * ticket request carries no cross-origin credentials by default.
   */
  jamSyncUrl?: string;
  /**
   * Where `workspace-gateway` lives. Defaults to the SAME-ORIGIN `/workspace`
   * prefix the deployment reverse-proxies to the gateway — the same shape as
   * `jamSyncUrl` and the design gateway, and for the same reason: a same-origin
   * default means a request carries no cross-origin credentials, and the origin
   * is correctable without a rebuild.
   *
   * Whether the workspace tier is ON is decided by the registry (`workspaceOrigin`,
   * CryptPad's own origin), not by this — so there is nothing to configure here for
   * a standard deployment.
   */
  workspaceGatewayUrl?: string;
  /**
   * Where the design gateway's ticket mint lives. Defaults to the same-origin
   * `/design-assets/design/ticket` the deployment reverse-proxies to the gateway,
   * so a mint carries no cross-origin credentials.
   */
  designMintUrl?: string;
  /** Inject a fake SDK client factory (tests). Defaults to the real `createClient`. */
  createClient?: CreateClientFn;
  /** Inject a fake `.well-known` lookup (tests). Defaults to `AutoDiscovery`. */
  discoverHomeserver?: DiscoverFn;
  /** Inject a fake `/login` flows probe (tests). Defaults to an unauthenticated fetch. */
  loginFlows?: LoginFlowsFn;
  /** Structured application logger. */
  logger?: Logger;
  /**
   * E2EE controls (M5). `enabled` gates crypto init entirely (default `true`;
   * clients whose SDK lacks `initRustCrypto` — the test fakes — are skipped
   * regardless). `persist` selects the persisted IndexedDB crypto store vs an
   * in-memory one; defaults to persisted where IndexedDB exists (the browser)
   * and in-memory elsewhere (the node integration environment).
   */
  crypto?: { enabled?: boolean; persist?: boolean };
  /**
   * UI-supplied driver for an SSO user-interactive-auth step (M6): given the
   * homeserver's UIA-SSO fallback URL, open it in a popup and resolve once the
   * user has re-authenticated at the IdP (typically when the popup closes).
   * Injected because opening/awaiting a popup is a UI concern — the data layer
   * only builds the URL and retries. Absent for password accounts and in tests
   * that don't exercise the SSO path; an SSO account that hits UIA without it
   * gets a clear "not available" error rather than a silent failure.
   */
  ssoUiaHandler?: (fallbackUrl: string) => Promise<void>;
}

const DEFAULT_CAPABILITIES: Capabilities = {
  tantivySearch: false,
  nativePush: false,
  backgroundSync: false,
  fileSystemStorage: false,
  typing: true,
};

/**
 * `/messages` pages fetched per "load older" step.
 *
 * A page is a hundred timeline events, and in an encrypted room the server
 * cannot pick comments out of them — so a page of a chatty room may hold none
 * at all. One page per step would offer the reader an empty step for every
 * quiet stretch of the room; five keeps a step meaningful without turning one
 * click into a crawl.
 */
const PAGES_PER_WINDOW = 5;

/** A non-empty string field from an unknown JSON object, or undefined. */
function asString(obj: unknown, key: string): string | undefined {
  if (typeof obj !== "object" || obj === null) return undefined;
  const value = (obj as Record<string, unknown>)[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * What the cache holds, as the data layer's DTO.
 *
 * `canExtend` is the negation of `complete` HERE and only here: this cache
 * always has the server's continuation until a window comes back without one,
 * so anything short of the start can be walked further. A layer without
 * pagination has to say `false` to both.
 */
const held = (from: HeldComments): BoardCommentHistoryDTO => ({
  comments: [...from.comments],
  complete: from.complete,
  canExtend: !from.complete,
});

/** The room-encryption algorithm we enable (Megolm — the only one Matrix defines). */
const MEGOLM_ALGORITHM = "m.megolm.v1.aes-sha2";

/**
 * Sync options. `initialSyncLimit` caps the first timeline pull per room;
 * `lazyLoadMembers` keeps the initial sync from pulling FULL member state for every
 * joined room — a large-account cost that grows with the account, not the viewport.
 * Heroes + timeline senders still load eagerly (room names, avatars, and per-event
 * sender info stay correct); the full member list loads on demand. Reads that need
 * the whole list ({@link WebDataLayer.listMembers}/`listBannedMembers`) call
 * {@link ensureMembersLoaded} first so they stay complete.
 */

/**
 * Force a room's full member list to load (a no-op unless lazy-loading is on and the
 * list hasn't been fetched yet). Best-effort: a fetch failure degrades to the
 * partially-loaded list rather than failing the read (a failed READ must never
 * block). Absent on the structural test fakes, so guarded by a typeof check.
 */
async function ensureMembersLoaded(room: Room): Promise<void> {
  const load = (room as { loadMembersIfNeeded?: () => Promise<boolean> }).loadMembersIfNeeded;
  if (typeof load === "function") await load.call(room).catch(() => undefined);
}
/**
 * Whether a persisted crypto store can be safely MANAGED here: we must be able to
 * enumerate its IndexedDB databases (`databases()` — absent on older Firefox) AND
 * coordinate cross-tab cleanup (the Web Locks API). If either is missing we'd
 * leave orphaned `chat-crypto:*` stores that can't be swept safely, so callers
 * fall back to a memory-only crypto store instead. (Uses globalThis so it's safe
 * to evaluate outside a browser, e.g. the node integration env.)
 */
function persistedCryptoManageable(): boolean {
  const idb = (globalThis as { indexedDB?: { databases?: unknown } }).indexedDB;
  const locks = (globalThis as { navigator?: { locks?: unknown } }).navigator?.locks;
  return idb !== undefined && typeof idb.databases === "function" && locks !== undefined;
}

/**
 * Browser-targeted `MatrixDataLayer` backed by `matrix-js-sdk`.
 *
 * This first cut implements only the auth methods (`discoverHomeserver`,
 * `loginPassword`, `logout`, `currentSession`). Everything else throws
 * `DataLayerError("Unsupported", …)` so consumers see a typed error rather
 * than a silent stub; later milestones replace each `Unsupported` with the
 * real SDK-backed implementation.
 *
 * The session is held in module-scoped state inside the instance for now;
 * persistence (HttpOnly refresh cookie via the token broker pattern in
 * the design spec) lands in M6.
 */
export class WebDataLayer implements MatrixDataLayer {
  private client: MatrixClient | null = null;
  private session: SessionDTO | null = null;
  /**
   * In-flight SSO attempt: the CSRF `state` nonce + the homeserver URL, held in
   * memory between `loginSsoStart` and `loginSsoComplete`. Survives because the
   * popup flow never navigates the opener (IL-4: no web storage). Null when no
   * SSO sign-in is pending.
   */
  private pendingSso: { state: string; baseUrl: string } | null = null;
  /**
   * Message search (E2EE slice 7): the encrypted-room content index + local-snapshot cache +
   * history crawl, extracted into its own collaborator (A5). Reads the live client via
   * `() => this.client` so its session-guard invariant (S4 — a retired session's crawl must not
   * repopulate the cleared index/cache) still compares against the layer's CURRENT session.
   * Attached on `establishSession`, detached + cleared on teardown. Assigned in the constructor
   * (the logger isn't set at field-init time).
   */
  private readonly searchService: WebSearchService;
  /**
   * Authenticity shields (E2EE, M5 follow-up), extracted into their own collaborator (A5). Owns
   * the per-event verdict cache, the `cryptoGeneration` counter (busted on trust changes), the
   * txn ids WE issued (so a server-forged cleartext "from yourself" is still shielded — N2/S1),
   * and the SDK listeners that keep shields live (S2 trust-change re-shield, S3 late-decrypt
   * re-emit). Reads the live client via `() => this.client` so its listener guard tracks the
   * current session. Assigned in the constructor (needs `cryptoApiOf`/`emit`).
   */
  private readonly shieldTracker: WebShieldTracker;
  /**
   * E2EE/crypto subsystem (A5): the leaf crypto ops (CryptoApi accessor, device list + verdict,
   * device-isolation default, UIA challenge), the secret-storage core (4S key caches, bootstrap,
   * the establishSession crypto callbacks), and crypto init (startWithCrypto). authGeneration,
   * cryptoInit, and activeCryptoPrefix stay layer-owned session glue; the engine reads them via
   * thunks so its guards track the current session.
   */
  private readonly cryptoEngine: WebCryptoEngine;
  /**
   * The room comment histories this session holds.
   *
   * Above the per-room `CommentStore` instances, which are rebuilt whenever a
   * board surface remounts: a cache inside one of those would be discarded by
   * the first re-render and walk the room's history again from scratch.
   */
  private readonly commentHistory: CommentHistory = createCommentHistory({
    loadWindow: (roomId, windows, signal) => this.crawlWindow(roomId, undefined, windows, signal),
    loadOlder: (roomId, token, signal) => this.crawlWindow(roomId, token, 1, signal),
    // Synchronous, and no request: what has arrived since the last look is in
    // the timeline the client is already syncing.
    loadRecent: (roomId) => Promise.resolve(this.timelineComments(roomId)),
  });
  /**
   * What the held comment histories must be told, ahead of everyone else.
   *
   * The cache is not a subscriber, because subscribers are UI: a board surface
   * re-listing because of `room.updated{comments}` would be served the very
   * history that has not yet heard about the change it is re-listing for. These
   * run first, on the same SDK signals — see `wireSdkEvents`.
   */
  private readonly commentSignals: CommentSignals = {
    changed: (roomId) => {
      this.markCommentsStale(roomId);
    },
    // A REBUILD, not a top-up. Which of the two this is cannot be seen at the
    // call site and is total for the reader — see `CommentHistory.rebuild`.
    keysArrived: (roomId) => {
      this.commentHistory.rebuild(roomId);
    },
    removed: (roomId, eventId) => {
      this.commentHistory.remove(roomId, [eventId]);
    },
  };
  /**
   * Bumped every time a session is established. A login snapshots it before its
   * token-exchange round-trip and bails if it changed — so a slow exchange can't
   * replace a session a racing login established meanwhile (single-flight).
   */
  private authGeneration = 0;
  /**
   * In-memory audit log for this signed-in session (IL-4: heap-only, lost on
   * reload). Created at login, cleared at logout; null when signed out.
   */
  /**
   * The workspace-gateway client, or null when no workspace tier is configured.
   * Created lazily at first use from the runtime config's gateway origin.
   */
  private workspaceClient: WorkspaceGatewayClient | null = null;
  private readonly workspaceGatewayUrl: string;
  private auditRecorder: AuditRecorder | null = null;
  private readonly createClient: CreateClientFn;
  private readonly discoverFn: DiscoverFn;
  private readonly loginFlowsFn: LoginFlowsFn;
  private readonly logger: Logger | undefined;
  /** UI-supplied SSO UIA popup driver (M6); see WebDataLayerOptions. */
  private readonly ssoUiaHandler: ((fallbackUrl: string) => Promise<void>) | undefined;
  /** E2EE (M5): whether to init the Rust crypto stack, and whether to persist it. */
  private readonly cryptoEnabled: boolean;
  private readonly persistCrypto: boolean;
  /**
   * In-flight crypto-init promise for the current client (E2EE, M5), or `null`.
   * The promise resolves once init has settled AND (if the client was retired
   * mid-init) its store has been wiped. `logout` awaits this before wiping so a
   * store created mid-logout is never left at rest (and to avoid a concurrent
   * init-vs-clear on the same IndexedDB).
   */
  private cryptoInit: Promise<void> | null = null;
  /**
   * In-flight `bootstrapEncryption` run (E2EE, M5), or `null`. Makes bootstrap
   * single-flight so concurrent callers share one run (the recovery key is minted
   * exactly once). Cleared when it settles and on session teardown.
   */
  private bootstrapInFlight: Promise<EncryptionBootstrapDTO> | null = null;
  /**
   * In-flight `changeRecoveryPassphrase` rotation (E2EE), or `null`. Half of the
   * ONE shared recovery-mutation lock: while EITHER this or {@link bootstrapInFlight}
   * is set, any other recovery mutation is rejected `Conflict` (no passphrase is
   * compared or retained — the lock is presence-only). Cleared when it settles and
   * on session teardown.
   */
  private rotationInFlight: Promise<EncryptionBootstrapDTO> | null = null;
  /**
   * The active client's crypto-store DB prefix (E2EE, M5), or `null`. Each
   * session gets its OWN crypto DB (see CryptoStoreLocks.dbPrefix) so a retired client's
   * wipe can't delete the DB a concurrently-establishing client is using — they
   * would otherwise share matrix-js-sdk's single default DB. `logout` captures
   * this to wipe the right store.
   */
  private activeCryptoPrefix: string | null = null;
  /**
   * Crypto-store DB naming + the multi-tab Web-Lock lifecycle + stale-store sweeping
   * (E2EE, M5). Owns what used to be a cluster of private methods on this class
   * (audit-3 A5 god-class slice); constructed with the persist flag below.
   */
  private readonly cryptoStore: CryptoStoreLocks;
  /**
   * Per-event-type subscriber registry (shared with InMemory + Tauri). `emit`
   * dispatches to the set for the event's `type`; `subscribe`/`emit` delegate here.
   */
  private readonly events = new DataLayerEmitter();
  /**
   * Detach function returned by `wireSdkEvents`. `null` when no sync stream
   * is attached (signed-out or pre-login). Logout drains and clears this so
   * a fresh login attaches a clean listener set.
   */
  private detachSdkListeners: (() => void) | null = null;
  /**
   * Detach function for the DM-invite auto-accept listeners. `null` when no
   * client is attached. Cleared on logout alongside the SDK bridge.
   */
  private detachDmAutoAccept: (() => void) | null = null;
  /** Reaction relations keyed by target event id. Shared with the SDK bridge. */
  readonly reactionCache = new ReactionCache();
  /** Rooms this session successfully created/flipped public before SDK state catches up. */
  private readonly locallyPublicRoomIds = new Set<string>();

  /** @see WebDataLayerOptions.jamSyncUrl */
  private readonly jamSyncUrl: string;

  /** @see WebDataLayerOptions.designMintUrl */
  private readonly designMintUrl: string;

  constructor(options: WebDataLayerOptions = {}) {
    this.createClient = options.createClient ?? createClient;
    this.discoverFn =
      options.discoverHomeserver ?? ((domain) => AutoDiscovery.findClientConfig(domain));
    this.loginFlowsFn = options.loginFlows ?? fetchLoginFlows;
    this.logger = options.logger;
    // Reads the live `this.client` so the search session-guard tracks the current session (S4).
    this.searchService = new WebSearchService(() => this.client, this.logger);
    // Reads the live `this.client` (listener session-guard) + borrows the layer's crypto/emit/DTO
    // helpers so the tracker stays free of crypto + reaction-cache internals.
    this.shieldTracker = new WebShieldTracker({
      currentClient: () => this.client,
      cryptoApiOf: (client) => this.cryptoEngine.cryptoApiOf(client),
      emit: (event) => {
        this.emit(event);
      },
      toTimelineDto: (event, room, client) =>
        eventToDto(event, room, this.reactionCache, client.getUserId(), client.baseUrl),
    });
    this.ssoUiaHandler = options.ssoUiaHandler;
    // Trailing slash stripped so the request path is not `//ticket`, which some
    // proxies normalise and others 404.
    this.jamSyncUrl = (options.jamSyncUrl ?? "/jam-sync").replace(/\/+$/, "");
    this.workspaceGatewayUrl = (options.workspaceGatewayUrl ?? "").replace(/\/+$/, "");
    this.designMintUrl = (options.designMintUrl ?? "/design-assets/design/ticket").replace(
      /\/+$/,
      "",
    );
    this.cryptoEnabled = options.crypto?.enabled ?? true;
    // Persist the crypto store only where we can safely MANAGE it: enumerate its
    // IndexedDB DBs (databases()) and coordinate cross-tab cleanup (Web Locks).
    // Without both, persisting would leave un-sweepable orphans across reloads, so
    // fall back to a memory-only crypto store (in node/integration too). Reload
    // re-authenticates under IL-4 regardless, so persistence isn't lost in
    // practice — see persistedCryptoManageable. An explicit `persist` overrides.
    this.persistCrypto = options.crypto?.persist ?? persistedCryptoManageable();
    this.cryptoStore = new CryptoStoreLocks(this.persistCrypto);
    // Crypto/E2EE subsystem (A5): leaf ops (slice 1), secret-storage core (slice 2), crypto-init +
    // store lifecycle (slice 3). Built after its config + store deps. authGeneration, cryptoInit,
    // and activeCryptoPrefix stay layer-owned (session-lifecycle glue — logout's store teardown
    // races them); the engine reads the live client/generation/init via thunks.
    this.cryptoEngine = new WebCryptoEngine({
      ssoUiaHandler: this.ssoUiaHandler,
      currentClient: () => this.client,
      currentGeneration: () => this.authGeneration,
      awaitCryptoInit: () => this.cryptoInit,
      cryptoStore: this.cryptoStore,
      cryptoEnabled: this.cryptoEnabled,
      persistCrypto: this.persistCrypto,
      logger: this.logger,
    });
  }

  /**
   * Test-only: attach the SDK event bridge to an already-set client without
   * going through the full `loginPassword` flow. Used by the reaction contract
   * harness so `addReaction` → `sendEvent` → timeline → `timeline.reaction`.
   */
  attachForTest(client: MatrixClient): void {
    this.detachSdkListeners?.();
    this.detachSdkListeners = wireSdkEvents(
      client,
      (event) => {
        this.emit(event);
      },
      this.reactionCache,
      this.commentSignals,
    );
  }

  // ─── Auth (implemented) ───────────────────────────────────────────────

  async discoverHomeserver(host: string): Promise<ServerInfoDTO> {
    // parseDomain throws DataLayerError("InvalidInput") on malformed input —
    // a synchronous throw from an async method becomes a Promise rejection,
    // so the contract holds.
    const domain = parseDomain(host);
    let result;
    try {
      result = await this.discoverFn(domain);
    } catch (err) {
      throw DataLayerError.of("NetworkError", "Could not reach the homeserver", {
        recoverable: true,
        context: { cause: String(err) },
      });
    }
    const hs = result["m.homeserver"];
    if (!hs) {
      // Malformed discovery payload: the well-known endpoint returned
      // something parseable but missing the homeserver entry.
      throw DataLayerError.of(
        "NotFound",
        `Discovery returned no m.homeserver entry for ${domain}`,
        { context: { domain } },
      );
    }
    if (hs.state !== AutoDiscoveryAction.SUCCESS || !hs.base_url) {
      throw DataLayerError.of("NotFound", `No Matrix homeserver discoverable at ${domain}`, {
        context: { state: hs.state },
      });
    }
    // Probe the discovered server's REAL login flows — the auth UI gates its SSO
    // affordances on `supportsSso`, so a successful ServerInfoDTO must carry probed
    // data, never a hardcoded default (a false default here hid the SSO button on
    // every SSO deployment with working discovery — audit-8 P1). A probe failure
    // throws (NetworkError) rather than guessing: the SSO gate then fails OPEN to
    // the deployment config instead of trusting a made-up "no SSO".
    let flowsResponse: Awaited<ReturnType<LoginFlowsFn>>;
    try {
      flowsResponse = await this.loginFlowsFn(hs.base_url);
    } catch (err) {
      throw DataLayerError.of("NetworkError", "Could not read the homeserver's login methods", {
        recoverable: true,
        context: { cause: String(err) },
      });
    }
    const flows = Array.isArray(flowsResponse.flows) ? flowsResponse.flows : [];
    const ssoFlow = flows.find((flow) => flow.type === "m.login.sso");
    const ssoIdentityProviders = (ssoFlow?.identity_providers ?? []).flatMap((idp) =>
      typeof idp.id === "string" && idp.id !== "" && typeof idp.name === "string"
        ? [{ id: idp.id, name: idp.name }]
        : [],
    );
    return {
      url: hs.base_url,
      supportsPassword: flows.some((flow) => flow.type === "m.login.password"),
      supportsSso: ssoFlow !== undefined,
      // Sliding-sync probing (a /versions read) is future work; nothing consumes it yet.
      supportsSlidingSync: false,
      ssoIdentityProviders,
    };
  }

  async registerAccount(server: string, username: string, password: string): Promise<void> {
    if (!username || !password) {
      throw DataLayerError.of("InvalidInput", "Username and password are required");
    }
    const temp = this.createClient({
      baseUrl: normalizeUrl(server),
      logger: createQuietSdkLogger(),
      store: new MemoryStore(),
    });
    const account = { username, password, inhibit_login: true };
    let session: string;
    try {
      await temp.registerRequest(account);
      return;
    } catch (err) {
      const challenge = readDummyAuthSession(err);
      if (challenge === null) throw translateSdkRegisterError(err);
      session = challenge;
    }
    try {
      await temp.registerRequest({ ...account, auth: { type: "m.login.dummy", session } });
    } catch (err) {
      throw translateSdkRegisterError(err);
    }
  }

  async loginPassword(server: string, username: string, password: string): Promise<SessionDTO> {
    if (!username || !password) {
      throw DataLayerError.of("InvalidInput", "Username and password are required");
    }
    const baseUrl = normalizeUrl(server);
    // Pass our quiet logger to both the temp (login) and authed clients so
    // the SDK's info/debug chatter doesn't pollute the dev console. Our
    // structured logger (`src/lib/log.ts`) remains the canonical surface
    // for our own observability events.
    const sdkLogger = createQuietSdkLogger();
    // IL-4: pass an explicit in-memory store with NO localStorage. The SDK's
    // default store is `new MemoryStore({ localStorage: globalThis.localStorage })`,
    // which persists `mxjssdk_memory_filter_FILTER_SYNC_<mxid>` — the user's MXID
    // in the key — at rest across reload AND logout. An own MemoryStore keeps the
    // whole store heap-only (gone on reload, re-auth required).
    const temp = this.createClient({ baseUrl, logger: sdkLogger, store: new MemoryStore() });

    // Snapshot the auth generation BEFORE any await below (the reuse lock check AND
    // the login round-trip). If a newer login establishes while we wait, the
    // check-and-claim further down detects the changed generation and this stale
    // login abandons instead of clobbering the newer session.
    const generation = this.authGeneration;

    // Invisible reload: reuse the remembered device_id so the persisted crypto store
    // is reused (no recovery-code prompt). Only when we persist the store AND a
    // device is remembered. Acquire that device's crypto-store lock ATOMICALLY
    // (ifAvailable) up front: if another tab holds it we DON'T reuse (two tabs must
    // never share one IndexedDB store); the held lock is adopted for this session by
    // startClientWithCrypto (or released if the login doesn't establish).
    // The reuse lock is a LOCAL handle for THIS attempt (never shared instance
    // state — overlapping logins must not clobber each other's lock).
    let reuseLock: CryptoLockHandle | null = null;
    let reuseDeviceId: string | null = null;
    if (this.persistCrypto) {
      const remembered = readPersistedDeviceId(baseUrl, username);
      if (remembered !== null) {
        reuseLock = await this.cryptoStore.tryHold(this.cryptoStore.dbPrefix(remembered));
        if (reuseLock !== null) reuseDeviceId = remembered;
      }
    }

    // Use `loginRequest` rather than the deprecated `login`. The deprecated
    // helper auto-installs partial credentials onto `temp`; loginRequest
    // returns the bare response and lets us construct a fresh client cleanly.
    let result: LoginResponse;
    try {
      result = await temp.loginRequest({
        type: "m.login.password",
        identifier: { type: "m.id.user", user: username },
        password,
        initial_device_display_name: "AstroNote (web)",
        ...(reuseDeviceId !== null ? { device_id: reuseDeviceId } : {}),
      });
    } catch (err) {
      reuseLock?.release(); // login failed — don't leak this attempt's lock
      throw translateSdkLoginError(err);
    }
    // Synchronous check-and-claim: nothing may await between this check and
    // establishSession (which bumps the generation), or two concurrent logins could
    // both pass and both establish. The stale path awaits a revoke.
    if (this.authGeneration !== generation) {
      reuseLock?.release(); // superseded — release this attempt's lock
      return this.abandonStaleLogin(baseUrl, result);
    }
    const session = this.establishSession(baseUrl, result, "password", reuseLock);
    // Remember the device for this (server, user) so the next reload reuses it.
    writePersistedDeviceId(baseUrl, username, result.device_id);
    return session;
  }

  /**
   * Build the authenticated client from a login result, wire the sync bridge +
   * DM-auto-accept, start the sync loop, and set the session + audit recorder.
   * Shared by `loginPassword` and `loginSsoComplete` — the only difference
   * between them is how the `LoginResponse` is obtained.
   */
  private establishSession(
    baseUrl: string,
    result: LoginResponse,
    authType: "password" | "sso",
    reuseLock?: CryptoLockHandle | null,
  ): SessionDTO {
    // Single-flight: retire any existing client first so a racing/replacement
    // login can't leave a second sync loop + listeners running, and drop any
    // pending SSO attempt so a late popup completion can't swap this session out.
    this.detachActiveClient();
    this.pendingSso = null;
    // Mark a new auth generation so any login still awaiting its token exchange
    // sees the change and abandons rather than overwriting this session.
    this.authGeneration++;
    // Snapshot the generation for THIS session's crypto callbacks. A bootstrap
    // whose long SDK awaits outlive a logout/re-login would otherwise let this
    // session's callbacks repopulate the shared 4S caches after teardown cleared
    // them — leaking recovery-key material into the next session's heap. Guarding
    // every callback on the generation makes a retired session's callbacks no-op.
    const generation = this.authGeneration;
    this.client = this.createClient({
      baseUrl,
      accessToken: result.access_token,
      userId: result.user_id,
      deviceId: result.device_id,
      logger: createQuietSdkLogger(),
      // IL-4: heap-only store, no localStorage.
      store: new MemoryStore(),
      // E2EE (M5): let the crypto stack cache + retrieve the 4S key in memory so
      // bootstrapSecretStorage can store the cross-signing + backup secrets (and
      // later, new-device restore can read them). Cleared on teardown.
      cryptoCallbacks: this.cryptoEngine.buildSecretStorageCallbacks(generation),
    });
    // Attach the SDK-event bridge BEFORE startClient so the first sync
    // transition (`null → PREPARED`) emits `session.state: online` to any
    // hook already subscribed. Detached on logout to keep listener counts
    // bounded across login cycles.
    this.detachSdkListeners = wireSdkEvents(
      this.client,
      (event) => {
        this.emit(event);
      },
      this.reactionCache,
      this.commentSignals,
    );
    // Auto-join incoming DM invites so a DM is a single shared room rather than
    // two one-sided ones (the recipient otherwise can't post). Attached before
    // startClient so the first sync's invites are caught via ClientEvent.Room.
    this.detachDmAutoAccept = wireDmAutoAccept(this.client);
    // Keep the encrypted-search index honest against redactions (slice 7).
    this.searchService.attach(this.client);
    // Keep authenticity shields live: refresh on late decryption + trust changes
    // (E2EE, M5 follow-up — otherwise a shield stays stale until unrelated
    // activity refetches, and a late-decrypted event never gains its shield).
    this.shieldTracker.attach(this.client);
    // Init the crypto stack, THEN kick off the sync loop (see
    // startClientWithCrypto). We deliberately don't await initial sync —
    // returning the session right away lets the UI flip to the signed-in
    // state immediately; listRooms returns whatever's in the local store
    // at call time and re-fetches as more rooms arrive.
    const cryptoDatabasePrefix = this.cryptoStore.dbPrefix(result.device_id);
    void this.cryptoStore.sweepExcept(cryptoDatabasePrefix);
    // Track this session's prefix + in-flight init so logout can wipe the right store and await
    // init before wiping (the engine owns the crypto-init logic; these stay layer-owned glue).
    this.activeCryptoPrefix = cryptoDatabasePrefix;
    this.cryptoInit = this.cryptoEngine.startWithCrypto(
      this.client,
      cryptoDatabasePrefix,
      reuseLock,
    );
    this.session = {
      userId: result.user_id,
      displayName: localpartOf(result.user_id),
      serverUrl: baseUrl,
      deviceId: result.device_id,
      authType,
    };
    // Start this session's in-memory audit log (heap-only, IL-4).
    this.auditRecorder = new AuditRecorder(
      { userId: result.user_id, deviceId: result.device_id },
      crypto.randomUUID(),
    );
    // The display name above is the localpart PLACEHOLDER — we return without
    // awaiting a sync so the UI flips to signed-in immediately. Hydrate the real
    // profile name in the background; on a change it emits session.state and the
    // central router refreshes the cached session (the design the tauri layer
    // documents but no layer implemented).
    void this.hydrateProfileName(result.user_id);
    return this.session;
  }

  /**
   * Replace the localpart display-name placeholder with the account's real
   * profile display name — the matrix `/profile/{user}` read — in the background
   * so login stays sync-free. On a change it updates the cached session and emits
   * `session.state`, which the central router turns into a session-query refresh
   * (the same path `setDisplayName` uses). Best-effort: any failure (offline, no
   * profile, an admin-cleared name) leaves the localpart placeholder in place.
   */
  private async hydrateProfileName(userId: string): Promise<void> {
    const client = this.client;
    if (client === null) return;
    let displayname: string | undefined;
    try {
      ({ displayname } = await client.getProfileInfo(userId));
    } catch {
      return; // keep the localpart placeholder
    }
    const name = displayname?.trim() ?? "";
    // Empty (never set, or admin-cleared) falls back to the localpart, never blank.
    const resolved = name === "" ? localpartOf(userId) : name;
    const current = this.session;
    // Only replace the exact placeholder THIS login set, and only while our own
    // client is still live. A logout (client → null) or a re-login (a fresh
    // client, even for the same user) must not be clobbered by a late /profile
    // response — and neither must a name the user changed via setDisplayName
    // meanwhile (its value is no longer the placeholder, so we bail).
    if (current === null) return;
    if (this.client !== client) return;
    if (current.displayName !== localpartOf(userId)) return;
    if (current.displayName === resolved) return;
    this.session = { ...current, displayName: resolved };
    this.emit({ type: "session.state", state: "online" });
  }

  /**
   * Begin a popup-based SSO sign-in. Returns the homeserver's SSO redirect URL
   * (the caller opens it in a popup) plus a `state` nonce held in memory for CSRF
   * correlation. Popup model = the opener never navigates, so the nonce + server
   * URL survive in the JS heap until `loginSsoComplete` — no web storage, so
   * IL-4 (no data at rest) holds. The homeserver appends `?loginToken=…` to our
   * callback, which postMessages `{ state, loginToken }` back to the opener.
   */
  async loginSsoStart(server: string, idpId?: string): Promise<SsoFlowDTO> {
    const baseUrl = normalizeUrl(server);
    const state = crypto.randomUUID();
    this.pendingSso = { state, baseUrl };
    // The callback page (public/sso-callback.html) reads `state` (echoed here)
    // and the homeserver-appended `loginToken`, then postMessages them home.
    // normalizeUrl leaves a trailing slash, so trim it before joining the path.
    const base = baseUrl.replace(/\/+$/, "");
    const callback = `${window.location.origin}/sso-callback.html?state=${encodeURIComponent(state)}`;
    // With an idpId (a per-provider button), target that provider directly via
    // `/redirect/{idpId}`; without one the homeserver shows its own IdP picker.
    const idpSegment = idpId !== undefined && idpId !== "" ? `/${encodeURIComponent(idpId)}` : "";
    const authorizeUrl = `${base}/_matrix/client/v3/login/sso/redirect${idpSegment}?redirectUrl=${encodeURIComponent(callback)}`;
    return { authorizeUrl, state };
  }

  /**
   * Complete an SSO sign-in. `code` carries the homeserver's `loginToken` from
   * the callback; `state` must match the nonce from `loginSsoStart` (CSRF guard).
   * Exchanges the loginToken via `m.login.token`, then establishes the session
   * exactly like a password login.
   */
  async loginSsoComplete(state: string, code: string): Promise<SessionDTO> {
    const pending = this.pendingSso;
    // Single-use: consume the pending attempt regardless of outcome.
    this.pendingSso = null;
    const unverified = (): DataLayerError =>
      DataLayerError.of("InvalidInput", "SSO sign-in could not be verified. Please try again.");
    if (pending === null) throw unverified();
    if (state !== pending.state) throw unverified();
    if (!code) throw DataLayerError.of("InvalidInput", "Missing SSO login token");
    const temp = this.createClient({
      baseUrl: pending.baseUrl,
      logger: createQuietSdkLogger(),
      store: new MemoryStore(),
    });
    // Snapshot before the token exchange so a session established during this
    // await (a racing login) isn't replaced by this older completion.
    const generation = this.authGeneration;
    let result: LoginResponse;
    try {
      result = await temp.loginRequest({
        type: "m.login.token",
        token: code,
        initial_device_display_name: "AstroNote (web)",
      });
    } catch (err) {
      throw translateSdkLoginError(err);
    }
    // Synchronous check-and-claim (see loginPassword) — no await between reading
    // the generation and establishSession; only the stale path awaits a revoke.
    if (this.authGeneration !== generation) return this.abandonStaleLogin(pending.baseUrl, result);
    return this.establishSession(pending.baseUrl, result, "sso");
  }

  async logout(): Promise<void> {
    // Invalidate any login still awaiting its token exchange so it abandons (and
    // revokes its token) instead of establishing a session after we've signed out.
    this.authGeneration++;
    const client = this.client;
    const session = this.session;
    const cryptoInit = this.cryptoInit;
    const cryptoPrefix = this.activeCryptoPrefix;
    // Clear ALL local state synchronously, BEFORE the network revoke. If a newer
    // login starts and establishes during the await, nothing here runs afterward
    // to clobber it. detachActiveClient takes listeners off first (so the
    // synthetic Sync(STOPPED) can't emit a stale session.state) and nulls the client.
    this.detachActiveClient();
    this.cryptoInit = null;
    this.activeCryptoPrefix = null;
    this.session = null;
    this.auditRecorder = null;
    this.pendingSso = null;
    this.locallyPublicRoomIds.clear();
    // Comments are room content, and this session no longer has any rooms. A
    // different account signing in next would otherwise read the previous one's
    // discussions out of memory.
    this.commentHistory.clear();
    // Explicit sign-out deactivates the device server-side, so forget the remembered
    // device_id — a later login must mint a fresh one, not reuse a dead device.
    // (Reload doesn't call logout, so the id survives a reload for invisible reuse.)
    if (session !== null) clearPersistedDeviceId(session.serverUrl, session.userId);
    if (client) {
      // Let any in-flight crypto init settle first: initRustCrypto may still be
      // creating the store, so wiping now would miss it (and a store written
      // after we return would linger at rest — IL-4). cryptoInit resolves only
      // after init has settled, so awaiting it also avoids a concurrent
      // init-vs-clear on the same IndexedDB. It never rejects (the IIFE catches).
      if (cryptoInit) await cryptoInit;
      // Wipe the crypto store BEFORE the network revoke so signing out doesn't
      // wait on it — key material must not linger for the next user on a shared
      // device. Scoped to this session's own prefix so a concurrent login (if any)
      // keeps its store. Best-effort and guarded for fakes (see CryptoStoreLocks.wipe).
      await this.cryptoStore.wipe(client, cryptoPrefix);
      // If a new login established while this logout was awaiting the old
      // crypto init/wipe, preserve that new active prefix. Otherwise
      // activeCryptoPrefix is still null and the sweep removes all our stale DBs.
      await this.cryptoStore.sweepExcept(this.activeCryptoPrefix);
      try {
        await client.logout(true);
      } catch {
        // Network errors during logout are not user-facing; local state is
        // already cleared so the UI flips immediately. Refresh tokens get
        // invalidated server-side on next contact.
      }
    }
  }

  /**
   * Synchronously detach the sync bridge + DM-auto-accept and stop the current
   * client, nulling it. Listeners come off BEFORE `stopClient` so the synthetic
   * `Sync(STOPPED)` can't emit a stale `session.state`. Does NOT revoke the token
   * server-side (that's `logout`'s job) — used to retire a client before a
   * replacement login establishes a new one.
   */
  private detachActiveClient(): void {
    if (this.detachSdkListeners) {
      this.detachSdkListeners();
      this.detachSdkListeners = null;
    }
    if (this.detachDmAutoAccept) {
      this.detachDmAutoAccept();
      this.detachDmAutoAccept = null;
    }
    // Search + shields own their own teardown: stop their SDK listeners + drop the session-scoped
    // caches (decrypted index/snapshot; shield verdicts). Never let one account's decrypted bodies
    // or device-trust verdicts survive into the next sign-in on a shared device.
    this.searchService.detach();
    this.shieldTracker.detach();
    // Same rule for cached reaction state (who reacted to what, by event id).
    this.reactionCache.clear();
    if (this.client) {
      try {
        this.client.stopClient();
      } catch {
        // stopClient should not throw, but defensively ignore if it does.
      }
    }
    this.client = null;
    // Drop the session-scoped 4S key material + bootstrap flag with the retired session (IL-4:
    // don't linger). The engine owns those caches now; the callbacks it built also no-op past this
    // generation.
    this.cryptoEngine.clearSessionState();
    // Retire any in-flight bootstrap/rotation so the next session starts fresh (the
    // old run aborts on its session-changed check).
    this.bootstrapInFlight = null;
    this.rotationInFlight = null;
    // Release this session's crypto Web Lock so its store becomes sweepable.
    this.cryptoStore.releaseHeldLock();
  }

  /**
   * Discard a login that lost the single-flight race: revoke the access token the
   * homeserver just issued (it succeeded server-side, so this avoids leaking a
   * live session/device), then reject. This is the ONLY async path after the
   * generation check — the winning path calls `establishSession` synchronously
   * right after the check (no `await` between read and claim), so two concurrent
   * exchanges can't both pass the check and both establish.
   */
  private async abandonStaleLogin(baseUrl: string, result: LoginResponse): Promise<never> {
    await this.revokeAbandonedLogin(baseUrl, result);
    throw DataLayerError.of(
      "InvalidInput",
      "Sign-in was superseded by another sign-in. Please try again.",
    );
  }

  /** Best-effort server-side revoke of an access token from a login we discard. */
  private async revokeAbandonedLogin(baseUrl: string, result: LoginResponse): Promise<void> {
    try {
      const client = this.createClient({
        baseUrl,
        accessToken: result.access_token,
        userId: result.user_id,
        deviceId: result.device_id,
        logger: createQuietSdkLogger(),
        store: new MemoryStore(),
      });
      await client.logout(true);
    } catch {
      // Best-effort: a failed revoke just leaves the orphaned token to expire.
    }
  }

  async currentSession(): Promise<SessionDTO | null> {
    if (this.session === null) return null;
    // Enrich with the live profile avatar (raw mxc) so a returning user's
    // existing avatar shows once sync populates their User object. A value set
    // this session via setProfileAvatar takes precedence (it's stored eagerly,
    // before the User object catches up).
    const liveMxc = this.client?.getUser(this.session.userId)?.avatarUrl ?? undefined;
    const avatarMxc = this.session.avatarMxc ?? liveMxc;
    return avatarMxc !== undefined ? { ...this.session, avatarMxc } : this.session;
  }

  async getEncryptionState(): Promise<EncryptionStateDTO> {
    const off: EncryptionStateDTO = {
      available: false,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: false,
    };
    // Wait for the async crypto init (WASM) to settle first. Without this, a read that
    // races startup — `useEncryptionState` mounts on shell load — sees no crypto API and
    // reports "unavailable", which then caches until a later invalidation. Matches the
    // other crypto flows; `.catch` keeps this method's never-throw guarantee if init failed.
    await this.cryptoInit?.catch(() => undefined);
    const client = this.client;
    const crypto = client ? this.cryptoEngine.cryptoApiOf(client) : undefined;
    if (!crypto) return off;
    try {
      const [crossSigningReady, backupVersion, ssStatus] = await Promise.all([
        crypto.isCrossSigningReady(),
        crypto.getActiveSessionBackupVersion(),
        crypto.getSecretStorageStatus(),
      ]);
      // A logout/re-login during the reads makes this session stale — report off
      // rather than a truthy `available` for a client that no longer exists.
      if (this.client !== client) return off;
      // Is the account ALREADY set up (so an un-cross-signed device must RESTORE, never
      // bootstrap fresh)? `ssStatus.defaultKeyId` is sync-delivered account data — it
      // reads null BEFORE the first sync, which used to misroute a set-up account into
      // the bootstrap path. Bootstrap doesn't fail there; it force-RESETS 4S + the key
      // backup (setUpSecretStorage → setupNewSecretStorage), silently invalidating the
      // user's saved recovery key. So when the local read says "not set up" on an
      // un-cross-signed device, confirm with the authoritative server check before we
      // could ever route to a reset.
      let accountIsSetUp = ssStatus.defaultKeyId !== null;
      const userId = client?.getUserId() ?? null;
      if (!crossSigningReady && !accountIsSetUp && userId !== null) {
        accountIsSetUp = await crypto.userHasCrossSigningKeys(userId, true).catch(() => false);
        if (this.client !== client) return off;
      }
      return {
        available: true,
        crossSigningReady,
        // getActiveSessionBackupVersion lags after bootstrap/reset (it becomes the
        // active version only after a sync round-trip). If we set up E2EE THIS
        // session, the backup exists now — report it enabled via the synchronous
        // bootstrappedThisSession flag so "setup done → create encrypted room" holds
        // immediately (and the UI toggle + create guard don't briefly disagree).
        keyBackupEnabled: backupVersion != null || this.cryptoEngine.wasBootstrappedThisSession(),
        // Account is set up but this device isn't cross-signed → restore from the
        // recovery code rather than bootstrap fresh (which would reset it).
        needsRecovery: !crossSigningReady && accountIsSetUp,
      };
    } catch {
      // A readiness read failed — we can't determine the E2EE state this call.
      // Report `off` (available:false), NOT a concrete truthy state: asserting
      // `needsRecovery:false, crossSigningReady:false` on a needs-recovery device
      // would route it into the bootstrap path (which fails on an already-set-up
      // account), whereas `available:false` gates BOTH bootstrap and restore
      // until a clean re-read routes correctly. Never throws (contract). (S5)
      return off;
    }
  }

  async restoreEncryption(recoveryKey: string): Promise<void> {
    // Capture the session this restore is FOR, before any await, and wait for
    // crypto init to settle (deferred after login). Mirrors bootstrapEncryption:
    // the entered recovery key is secret material, so a logout/re-login mid-restore
    // must never let us write it into (or operate on) a different session's state.
    const client = this.client;
    const recorder = this.auditRecorder;
    if (this.cryptoInit) await this.cryptoInit;
    const stillActive = (): boolean => this.client === client;
    const unsupported = (): DataLayerError =>
      DataLayerError.of("Unsupported", "Encryption is not available on this session");
    if (!stillActive()) throw unsupported();
    const crypto = client ? this.cryptoEngine.cryptoApiOf(client) : undefined;
    if (!client || !crypto) throw unsupported();

    // One try wraps the WHOLE flow so a raw SDK error from ANY secret-storage /
    // crypto call is translated — never leaked untyped. Our own throws below carry
    // the precise reason (InvalidInput / Unsupported) and pass through unchanged;
    // everything else classifies as NetworkError (transient) / ServerError.
    let cachedKeyId: string | null = null;
    try {
      const secretStorage = client.secretStorage;
      const keyId = await secretStorage.getDefaultKeyId();
      if (!stillActive()) throw unsupported();
      if (keyId === null) {
        throw DataLayerError.of("InvalidInput", "No recovery is set up for this account");
      }

      // Read the (server-controlled) default-key descriptor and validate it
      // FAIL-CLOSED before deriving/caching ANY key. `checkKey` returns true for a
      // MAC-less descriptor, and account data is attacker-influenceable, so this is
      // the load-bearing guard (Codex correction #5). A malformed descriptor is
      // InvalidInput — nothing is derived, nothing is cached.
      const keyTuple = await secretStorage.getKey(keyId);
      if (!stillActive()) throw unsupported();
      if (keyTuple === null) {
        throw DataLayerError.of("InvalidInput", "No recovery is set up for this account");
      }
      const keyInfo = keyTuple[1];
      const validation = validateSecretStorageDescriptor(keyInfo);
      if (!validation.ok) {
        throw DataLayerError.of("InvalidInput", validation.reason);
      }

      // Passphrase-first, base58-fallback. The entered `recoveryKey` may be the
      // memorized recovery passphrase (derive the 4S key via PBKDF2 from the
      // descriptor's m.pbkdf2 block) OR the base58 escrow key. Either way, the
      // LOCAL checkKey (an HMAC check — no network) is the definitive "wrong
      // secret" signal, so a failure AFTER a key is verified is a transient/server
      // problem, not a bad secret — don't misreport it.
      let privateKey: Uint8Array<ArrayBuffer> | null = null;

      // Only attempt passphrase derivation when the (already-validated) descriptor
      // advertises a PBKDF2 block; a base58-only descriptor has none.
      const passInfo = validation.hasPassphrase ? keyInfo.passphrase : undefined;
      if (passInfo) {
        let derived: Uint8Array<ArrayBuffer> | null = null;
        try {
          derived = await deriveRecoveryKeyFromPassphrase(
            recoveryKey,
            passInfo.salt,
            passInfo.iterations,
            passInfo.bits,
          );
        } catch {
          // Derivation failed → the secret isn't a passphrase for this descriptor;
          // fall through to the base58 escrow path (never half-apply).
          derived = null;
        }
        if (!stillActive()) throw unsupported();
        if (derived !== null) {
          const passphraseMatches = await secretStorage.checkKey(derived, keyInfo);
          if (!stillActive()) throw unsupported();
          if (passphraseMatches) privateKey = derived;
        }
      }

      // Base58 escrow fallback (and the only path for a random/base58-only key).
      if (privateKey === null) {
        let decoded: Uint8Array<ArrayBuffer>;
        try {
          decoded = decodeRecoveryKey(recoveryKey.trim());
        } catch {
          throw DataLayerError.of(
            "InvalidInput",
            "That doesn’t look like a valid recovery passphrase or key",
          );
        }
        if (!stillActive()) throw unsupported();
        const matches = await secretStorage.checkKey(decoded, keyInfo);
        if (!stillActive()) throw unsupported();
        if (!matches) {
          throw DataLayerError.of("InvalidInput", "That recovery passphrase or key didn’t match");
        }
        privateKey = decoded;
      }

      // Secret verified: make it available to the SDK's getSecretStorageKey callback,
      // import cross-signing (cross-sign this device), then restore the key backup.
      this.cryptoEngine.cacheSecretStorageKey(keyId, privateKey);
      cachedKeyId = keyId;
      await crypto.bootstrapCrossSigning({});
      if (!stillActive()) throw unsupported();
      await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
      if (!stillActive()) throw unsupported();
      await crypto.restoreKeyBackup();
      // The LAST await needs the guard too: a logout/re-login completing while
      // the backup restore was in flight must abort (and audit `failed` below),
      // not fall through to a success result for a retired session.
      if (!stillActive()) throw unsupported();
    } catch (err) {
      // Clear the cached key ONLY if we cached it AND this is still our session —
      // never touch a later session's key map (logout already cleared ours).
      if (cachedKeyId !== null && stillActive())
        this.cryptoEngine.forgetSecretStorageKey(cachedKeyId);
      // Preserve our own typed errors (InvalidInput reasons + session-change
      // guards), then audit + rethrow. A wrong/malformed code (InvalidInput) is
      // user-correctable input, not an auditable state change.
      const translated = DataLayerError.is(err)
        ? err
        : looksLikeNetworkError(err)
          ? DataLayerError.of("NetworkError", "Couldn’t reach the homeserver to restore", {
              recoverable: true,
              context: { cause: String(err) },
            })
          : DataLayerError.of("ServerError", "Couldn’t restore your encrypted messages", {
              context: { cause: String(err) },
            });
      if (translated.code !== "InvalidInput") {
        await this.recordAudit({ action: "key_backup_restored", result: "failed" }, recorder);
      }
      throw translated;
    }
    // This device restored + cross-signed itself from the backup. Action +
    // result only — the recovery code never reaches the audit log.
    await this.recordAudit({ action: "key_backup_restored", result: "success" }, recorder);
  }

  async bootstrapEncryption(passphrase: string): Promise<EncryptionBootstrapDTO> {
    // Strength gate FIRST — the security control for passphrase-derived 4S (offline
    // brute-force of the homeserver blob must be infeasible). Reject empty AND weak
    // here, BEFORE single-flight coalescing, so a weak call can never ride an
    // in-flight strong bootstrap's promise and return success. The user id is a
    // penalized input so a passphrase resembling it fails. Shared with the UI meter
    // via the same pure function.
    if (!passphraseStrength(passphrase, [this.session?.userId ?? ""]).acceptable) {
      throw DataLayerError.of("InvalidInput", "Passphrase is too weak");
    }
    // Shared recovery-mutation lock: a rotation in flight must reject a concurrent
    // bootstrap (Conflict) — the two must never interleave their 4S writes. (Two
    // concurrent bootstraps still COALESCE below onto one run, minting one key.)
    if (this.rotationInFlight !== null) {
      throw DataLayerError.of("Conflict", "Another recovery change is already in progress");
    }
    // Single-flight: a bootstrap mints the recovery key exactly once and resets
    // key backup, so concurrent callers must share ONE run (else two of them
    // could both pass the readiness check and each mint a key). Return the
    // in-flight promise if one is already running — coalesced callers also
    // skip the audit below, so one run records at most one entry.
    if (this.bootstrapInFlight) return this.bootstrapInFlight;
    // Captured for audit attribution (see recordAudit) before any await.
    const recorder = this.auditRecorder;
    const run = this.cryptoEngine.runBootstrap(passphrase);
    this.bootstrapInFlight = run;
    try {
      const result = await run;
      // Audit only a bootstrap that SET SOMETHING UP (idempotent re-checks are
      // reads, not state changes). Never any key material — action+result only.
      if (result.recoveryKey !== null) {
        await this.recordAudit({ action: "key_backup_created", result: "success" }, recorder);
      }
      return result;
    } catch (err) {
      if (!(DataLayerError.is(err) && err.code === "InvalidInput")) {
        await this.recordAudit({ action: "key_backup_created", result: "failed" }, recorder);
      }
      throw err;
    } finally {
      // Only clear if still ours (a session change may have replaced it).
      if (this.bootstrapInFlight === run) this.bootstrapInFlight = null;
    }
  }

  async changeRecoveryPassphrase(passphrase: string): Promise<EncryptionBootstrapDTO> {
    // Strength gate FIRST — the security control for passphrase-derived 4S (offline
    // brute-force of the homeserver blob must be infeasible). Reject empty AND weak
    // here, BEFORE the lock, so a weak call can never take the lock or reach the
    // SDK. The user id is a penalized input so a passphrase resembling it fails.
    if (!passphraseStrength(passphrase, [this.session?.userId ?? ""]).acceptable) {
      throw DataLayerError.of("InvalidInput", "Passphrase is too weak");
    }
    // ONE shared recovery-mutation lock: while a bootstrap OR another rotation is
    // in flight, reject this one (Conflict) rather than racing two staged rotations
    // (each `store` REPLACES the per-secret ciphertext map — concurrent writers
    // would clobber each other). Presence-only: no passphrase is compared or held.
    if (this.bootstrapInFlight !== null || this.rotationInFlight !== null) {
      throw DataLayerError.of("Conflict", "Another recovery change is already in progress");
    }
    const run = this.cryptoEngine.rotateToPassphrase(passphrase);
    this.rotationInFlight = run;
    try {
      return await run;
    } finally {
      // Only clear if still ours (a session change may have replaced it).
      if (this.rotationInFlight === run) this.rotationInFlight = null;
    }
  }

  async resetEncryption(_password: string): Promise<EncryptionBootstrapDTO> {
    // matrix-js-sdk's rust-crypto reset deletes server-side key backups and secret
    // storage before it asks the app to satisfy UIA. That makes both SSO and
    // password reset unsafe: a closed SSO popup or wrong password can leave the
    // account half-reset before auth has succeeded. Refuse before entering the SDK
    // until there is a pre-authenticated reset API/flow.
    throw DataLayerError.of(
      "Unsupported",
      "Resetting encryption is unavailable because it cannot be authenticated before deleting existing encryption state.",
    );
  }

  async listOwnDevices(): Promise<OwnDeviceDTO[]> {
    const client = this.client;
    const session = this.session;
    if (!client || !session) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const devices = await this.cryptoEngine.fetchOwnDevicesRaw(client);
    // Session may have changed during the fetch — never mix another session's
    // device list (or crypto verdicts) into this call.
    if (this.client !== client) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const crypto = this.cryptoEngine.cryptoApiOf(client);
    const list = await Promise.all(
      devices.map(
        async (d): Promise<OwnDeviceDTO> => ({
          deviceId: d.device_id,
          displayName: d.display_name ?? null,
          isCurrent: d.device_id === session.deviceId,
          verified: await this.cryptoEngine.deviceVerdict(crypto, session.userId, d.device_id),
          lastSeenTs: d.last_seen_ts ?? null,
          lastSeenIp: d.last_seen_ip ?? null,
        }),
      ),
    );
    // Current session first (contract), then most recently seen; unknown last.
    list.sort(
      (a, b) =>
        Number(b.isCurrent) - Number(a.isCurrent) || (b.lastSeenTs ?? -1) - (a.lastSeenTs ?? -1),
    );
    return list;
  }

  async signOutDevice(deviceId: string, password: string): Promise<void> {
    const client = this.client;
    const session = this.session;
    if (!client || !session) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    if (deviceId === session.deviceId) {
      throw DataLayerError.of("InvalidInput", "Use sign out to end this session");
    }
    // NB: don't pre-require a password — an SSO account satisfies UIA via the
    // popup, not a password. The password (if any) is only demanded once the
    // 401 tells us this account uses the password stage (below).
    const recorder = this.auditRecorder;
    // A rejected password (InvalidInput) is user-correctable input, not an
    // auditable state change — matching the other crypto flows.
    const auditFailure = async (err: unknown): Promise<DataLayerError> => {
      const translated = classifySignOutDeviceError(err);
      if (translated.code !== "InvalidInput") {
        await this.recordAudit(
          { action: "device_removed", target: { deviceId }, result: "failed" },
          recorder,
        );
      }
      return translated;
    };
    // Device deletion is UIA-guarded: the bare attempt either succeeds (inside
    // the server's re-auth grace window) or 401s with a UIA challenge we must
    // satisfy — by SSO popup (SSO accounts) or password (password accounts).
    try {
      await client.deleteDevice(deviceId);
    } catch (err) {
      const uiaSession = readUiaSession(err);
      if (uiaSession === undefined) throw await auditFailure(err);
      const authDict = await this.cryptoEngine.satisfyUia(
        err,
        client,
        session.userId,
        uiaSession,
        password,
        "Your password is required to sign out a device",
      );
      if (this.client !== client) throw unsupported("signOutDevice"); // session changed during SSO
      try {
        await client.deleteDevice(deviceId, authDict);
      } catch (err2) {
        throw await auditFailure(err2);
      }
    }
    // The device was deleted server-side (its token + E2EE identity retired).
    await this.recordAudit(
      { action: "device_removed", target: { deviceId }, result: "success" },
      recorder,
    );
  }

  async signOutOtherDevices(password: string): Promise<void> {
    const client = this.client;
    const session = this.session;
    if (!client || !session) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const devices = await this.cryptoEngine.fetchOwnDevicesRaw(client);
    const otherIds = devices.map((d) => d.device_id).filter((id) => id !== session.deviceId);
    if (otherIds.length === 0) return; // only this session — nothing to sign out
    const recorder = this.auditRecorder;
    const summary = `${String(otherIds.length)} other device${otherIds.length === 1 ? "" : "s"}`;
    const auditFailure = async (err: unknown): Promise<DataLayerError> => {
      const translated = classifySignOutDeviceError(err);
      if (translated.code !== "InvalidInput") {
        await this.recordAudit(
          { action: "device_removed", target: { deviceId: summary }, result: "failed" },
          recorder,
        );
      }
      return translated;
    };
    // Bulk deletion is UIA-guarded exactly like the single case, but ONE challenge
    // covers the whole batch — the point of doing it server-side rather than N calls.
    try {
      await client.deleteMultipleDevices(otherIds);
    } catch (err) {
      const uiaSession = readUiaSession(err);
      if (uiaSession === undefined) throw await auditFailure(err);
      const authDict = await this.cryptoEngine.satisfyUia(
        err,
        client,
        session.userId,
        uiaSession,
        password,
        "Your password is required to sign out all other devices",
      );
      if (this.client !== client) throw unsupported("signOutOtherDevices"); // session changed during SSO
      try {
        await client.deleteMultipleDevices(otherIds, authDict);
      } catch (err2) {
        throw await auditFailure(err2);
      }
    }
    await this.recordAudit(
      { action: "device_removed", target: { deviceId: summary }, result: "success" },
      recorder,
    );
  }

  // ─── Everything else (Unsupported until further chunks) ──────────────

  async listSpaces(): Promise<SpaceDTO[]> {
    const client = this.requireClient();
    return client
      .getRooms()
      .filter((room) => isJoinedRoom(room, client) && isSpace(room))
      .map((room) => spaceToDto(room, client));
  }
  async getSpaceTree(spaceId: string): Promise<SpaceTreeDTO> {
    const { client, room } = this.requireSpace(spaceId);
    return { space: spaceToDto(room, client), children: spaceChildRefs(room, client) };
  }
  /**
   * Shared create path for createRoom / createSpace. Trims + validates the name,
   * qualifies bare-localpart invites, builds the preset/visibility options
   * (merging `extra`, e.g. a Space's `creation_content`), and runs the
   * public→alias / private branch. Returns the new room id, the trimmed name,
   * and the client (callers do their own DTO mapping + emit).
   *
   * "public" → open join rule + a best-effort directory-listing request (the
   * server may restrict it) + a best-effort hidden unique alias
   * (`#name-<suffix>:server`) for a stable shareable address; the suffix
   * regenerates on collision and is dropped if the server refuses — never
   * failing the create over the alias. Unencrypted in MVP (E2EE is later).
   */
  private async createMatrixRoom(
    input: {
      name: string;
      visibility: "private" | "public";
      invite: string[];
      encrypted?: boolean;
    },
    opts: { entity: "room" | "space"; extra?: Partial<ICreateRoomOpts> },
  ): Promise<{ client: MatrixClient; roomId: string; name: string }> {
    const client = this.requireClient();
    const name = input.name.trim();
    if (!name) {
      const label = opts.entity === "space" ? "Space" : "Room";
      throw DataLayerError.of("InvalidInput", `${label} name is required`);
    }
    // Creating an encrypted room is irreversible, so require E2EE to be FULLY set up
    // (not just "crypto loaded") — same bar as the create-room UI gate, via the
    // shared predicate. Otherwise the room's keys can't be cross-signed/backed up.
    if (input.encrypted === true && !isEncryptionReadyForRoom(await this.getEncryptionState())) {
      throw DataLayerError.of("Unsupported", "Encryption isn’t fully set up on this session");
    }
    const domain = domainOf(client.getUserId() ?? "");
    const invite = input.invite
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
      .map((id) => qualifyUserId(id, domain));
    const baseOptions: ICreateRoomOpts = {
      name,
      preset: input.visibility === "public" ? Preset.PublicChat : Preset.PrivateChat,
      visibility: input.visibility === "public" ? Visibility.Public : Visibility.Private,
      invite,
      ...opts.extra,
    };
    // Turn on E2EE at creation via the m.room.encryption state event. The SDK then
    // encrypts sends + decrypts receives automatically once crypto is up.
    if (input.encrypted === true) {
      baseOptions.initial_state = [
        ...(baseOptions.initial_state ?? []),
        { type: "m.room.encryption", state_key: "", content: { algorithm: MEGOLM_ALGORITHM } },
      ];
    }
    const roomId =
      input.visibility === "public"
        ? await createPublicRoomWithAlias(client, baseOptions, name)
        : await createRoomOrThrow(client, baseOptions);
    if (input.visibility === "public") {
      this.locallyPublicRoomIds.add(roomId);
    } else {
      this.locallyPublicRoomIds.delete(roomId);
    }
    return { client, roomId, name };
  }
  async createSpace(input: CreateSpaceInput): Promise<SpaceDTO> {
    const { client, roomId, name } = await this.auditedAction(
      "create this space",
      { action: "room_created" },
      () =>
        this.createMatrixRoom(input, {
          entity: "space",
          extra: { creation_content: { type: RoomType.Space } },
        }),
      (created) => ({ spaceId: created.roomId }),
    );
    // Give the space a default channel ("general"), attached as a suggested
    // child — so there's a place to chat from the start. Do not pass the space
    // invitees to the child room: that creates two visible invites. For private
    // spaces, make the child restricted to parent-space members so accepting the
    // single space invite is enough to access the landing channel.
    // Sent by id (sendStateEvent), not via addRoomToSpace, so it doesn't depend
    // on the just-created space being in the local store yet (createSpace can
    // resolve before sync catches up). Best-effort: a space without its default
    // channel is still usable.
    try {
      const channel = await this.createMatrixRoom(
        { name: LANDING_CHANNEL_NAME, visibility: input.visibility, invite: [] },
        { entity: "room" },
      );
      // The landing channel is a real room creation — audit it like any other,
      // tied to its parent space. Best-effort, so this only records on success;
      // a swallowed failure below isn't a user-facing denied/failed action.
      await this.recordAudit({
        action: "room_created",
        result: "success",
        target: { roomId: channel.roomId },
        context: { spaceId: roomId, role: "landing_channel" },
      });
      const via = domainOf(client.getUserId() ?? "");
      if (input.visibility === "private") {
        await client.sendStateEvent(
          channel.roomId,
          EventType.RoomJoinRules,
          {
            join_rule: JoinRule.Restricted,
            allow: [{ type: RestrictedAllowType.RoomMembership, room_id: roomId }],
          },
          "",
        );
      }
      await client.sendStateEvent(
        roomId,
        EventType.SpaceChild,
        { via: [via], suggested: true },
        channel.roomId,
      );
      // Child linked into the space — record the membership add now that it stuck.
      await this.recordAudit({
        action: "space_room_added",
        result: "success",
        target: { spaceId: roomId, roomId: channel.roomId },
      });
    } catch {
      // best-effort
    }
    const room = client.getRoom(roomId);
    // Emit room.updated (a Space is a room) so the spaces query invalidates.
    this.emit({ type: "room.updated", roomId });
    return room
      ? { ...spaceToDto(room, client), name: room.name || name }
      : // The creator is an admin of the space they just made.
        { id: roomId, name, childCount: 0, canManage: true };
  }
  async getSpaceRooms(spaceId: string): Promise<SpaceRoomDTO[]> {
    const { client } = this.requireSpace(spaceId);
    // maxDepth 1 = the space + its direct children only (no nested descendants).
    // Page through next_batch so a space with >50 children isn't truncated; the
    // space's children_state (with the suggested flags) rides along on page 1.
    const rooms: HierarchyRooms = [];
    let from: string | undefined;
    try {
      do {
        const page = await client.getRoomHierarchy(spaceId, 50, 1, false, from);
        rooms.push(...page.rooms);
        from = page.next_batch;
      } while (from !== undefined);
    } catch (err) {
      throw translateActionError(err, "load this space's rooms");
    }
    return hierarchyToSpaceRooms(rooms, spaceId, client);
  }
  async addRoomToSpace(spaceId: string, roomId: string, suggested: boolean): Promise<void> {
    const { client, room } = this.requireSpace(spaceId);
    // `via` routes joins to the child; its own server is the natural choice.
    const via = domainOf(roomId) || domainOf(client.getUserId() ?? "");
    await this.auditedAction(
      "add the room to this space",
      { action: "space_room_added", target: { spaceId, roomId }, context: { suggested } },
      async () => {
        await client.sendStateEvent(
          spaceId,
          EventType.SpaceChild,
          { via: [via], suggested },
          roomId,
        );
      },
    );
    // room.updated on the space → spaceTree(spaceId) invalidates, refreshing the view.
    this.emit({ type: "room.updated", roomId: room.roomId });
  }
  async removeRoomFromSpace(spaceId: string, roomId: string): Promise<void> {
    const { client, room } = this.requireSpace(spaceId);
    await this.auditedAction(
      "remove the room from this space",
      { action: "space_room_removed", target: { spaceId, roomId } },
      async () => {
        // Empty content tombstones the child (no `via` → inactive).
        await client.sendStateEvent(spaceId, EventType.SpaceChild, {}, roomId);
      },
    );
    this.emit({ type: "room.updated", roomId: room.roomId });
  }
  async listRooms(filter: RoomFilter): Promise<RoomDTO[]> {
    // spaceId requires space-hierarchy resolution; that lands with
    // getSpaceTree. Until then, reject explicitly rather than silently
    // returning unfiltered results — which would corrupt any
    // Space-scoped UI.
    if (filter.spaceId !== undefined) {
      throw DataLayerError.of("Unsupported", "Filtering rooms by spaceId is not implemented yet", {
        context: { field: "spaceId" },
      });
    }
    const client = this.client;
    if (!client) {
      throw DataLayerError.of("NotAuthenticated", "Not signed in");
    }
    let rooms = client
      .getRooms()
      // Joined conversation rooms only. Exclude spaces: an m.space room has
      // isDm:false, so without this it would leak into the Rooms list (and open
      // a container in RoomView) as well as the space rail. The SDK store may
      // also retain left/stale rooms — drop those too, or a stale room appears
      // in the rail and then fails sendMessage with "not in room".
      .filter((room) => isJoinedRoom(room, client) && !isSpace(room))
      .map((room) => roomToDto(room, client));
    if (filter.isDm !== undefined) rooms = rooms.filter((r) => r.isDm === filter.isDm);
    if (filter.hasUnread === true) rooms = rooms.filter((r) => r.unread.total > 0);
    if (filter.search) {
      const needle = filter.search.toLowerCase();
      rooms = rooms.filter((r) => r.name.toLowerCase().includes(needle));
    }
    rooms.sort((a, b) => b.lastActivityTs - a.lastActivityTs);
    return rooms;
  }
  async getRoom(roomId: string): Promise<RoomDetailDTO> {
    const { client, room } = this.requireRoom(roomId);
    return roomToDetailDto(room, client);
  }
  async listDms(): Promise<RoomDTO[]> {
    // roomToDto now derives isDm from m.direct, so the shared filter does the work.
    return this.listRooms({ isDm: true });
  }
  async createRoom(input: CreateRoomInput): Promise<RoomDTO> {
    const { client, roomId, name } = await this.auditedAction(
      "create this room",
      { action: "room_created" },
      () => this.createMatrixRoom(input, { entity: "room" }),
      (created) => ({ roomId: created.roomId }),
    );
    // The room may not be in the store synchronously after createRoom; fall back
    // to a minimal DTO so the caller can navigate immediately. Prefer the
    // just-typed name over the id until room state syncs.
    const room = client.getRoom(roomId);
    const dto = room
      ? { ...roomToDto(room, client), name: room.name || name }
      : minimalRoomDto(roomId, name);
    // We just created it encrypted, but m.room.encryption may not be in local sync
    // state yet — reflect it now so the caller doesn't briefly render it unencrypted.
    if (input.encrypted === true) {
      dto.encryption = { kind: "e2ee", algorithm: MEGOLM_ALGORITHM };
    }
    this.emit({ type: "room.updated", roomId: dto.id });
    return dto;
  }
  async updateRoom(roomId: string, patch: RoomSettingsPatch): Promise<void> {
    const { client, room } = this.requireRoom(roomId);
    const name = patch.name !== undefined ? patch.name.trim() : undefined;
    if (name === "") throw DataLayerError.of("InvalidInput", "Room name is required");
    await this.auditedAction(
      "update room settings",
      {
        action: "room_setting_changed",
        target: { roomId },
        context: { fields: Object.keys(patch) },
      },
      async () => {
        if (name !== undefined) await client.setRoomName(roomId, name);
        if (patch.topic !== undefined) await client.setRoomTopic(roomId, patch.topic);
        if (patch.visibility !== undefined) {
          await client.sendStateEvent(
            roomId,
            EventType.RoomJoinRules,
            { join_rule: patch.visibility === "public" ? JoinRule.Public : JoinRule.Invite },
            "",
          );
          // Directory listing is best-effort (server may restrict it) — don't fail
          // the visibility change over it. The join-rule change above is the
          // meaningful, surfaced part.
          try {
            await client.setRoomDirectoryVisibility(
              roomId,
              patch.visibility === "public" ? Visibility.Public : Visibility.Private,
            );
          } catch {
            // best-effort
          }
          // Going public without a handle yet → best-effort mint a hidden unique
          // alias (mirrors createRoom) so the room has a stable shareable address
          // even where the directory is restricted.
          if (patch.visibility === "public") {
            await ensurePublicRoomAlias(client, room, name ?? room.name);
          }
        }
      },
    );
    if (patch.visibility === "public") {
      this.locallyPublicRoomIds.add(roomId);
    } else if (patch.visibility === "private") {
      this.locallyPublicRoomIds.delete(roomId);
    }
    // Emit so the open header / settings panel refresh without waiting for sync.
    const updated = client.getRoom(roomId);
    if (updated) this.emit({ type: "room.updated", roomId: updated.roomId });
  }
  async enableRoomEncryption(roomId: string): Promise<void> {
    const { client, room } = this.requireRoom(roomId);
    // One-way + idempotent guard: Matrix has no un-encrypt, so re-enabling is a
    // no-op the UI shouldn't offer — reject clearly instead of a silent re-send.
    if (room.hasEncryptionStateEvent()) {
      throw DataLayerError.of("InvalidInput", "This room is already encrypted");
    }
    // Defense in depth (parity with createRoom's encrypted guard): enabling
    // encryption is IRREVERSIBLE, so the data layer — not just the UI — refuses it
    // unless the account's own E2EE is fully set up. Otherwise a stale-UI or direct
    // caller could permanently encrypt a room the user then can't send into.
    if (!isEncryptionReadyForRoom(await this.getEncryptionState())) {
      throw DataLayerError.of("Unsupported", "Encryption isn’t fully set up on this session");
    }
    await this.auditedAction(
      "enable room encryption",
      { action: "room_setting_changed", target: { roomId }, context: { fields: ["encryption"] } },
      async () => {
        await client.sendStateEvent(
          roomId,
          EventType.RoomEncryption,
          { algorithm: MEGOLM_ALGORITHM },
          "",
        );
      },
    );
    // Emit so the open header / settings panel flip to encrypted without waiting
    // for the state event to round-trip through sync.
    const updated = client.getRoom(roomId);
    if (updated) this.emit({ type: "room.updated", roomId: updated.roomId });
  }
  async setRoomAvatar(roomId: string, image: Blob): Promise<void> {
    const { client, room } = this.requireRoom(roomId);
    let mxc: string;
    try {
      ({ content_uri: mxc } = await client.uploadContent(image));
      await client.sendStateEvent(roomId, EventType.RoomAvatar, { url: mxc }, "");
    } catch (err) {
      throw translateActionError(err, "set the avatar");
    }
    this.emit({ type: "room.updated", roomId: room.roomId });
  }
  async uploadMedia(blob: Blob): Promise<string> {
    const client = this.requireClient();
    // Explicit, as in setProfileAvatar: client and session normally move
    // together, but an upload is an act performed BY an account and must not
    // proceed for a layer that no longer has one.
    if (this.session === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    try {
      const { content_uri: mxc } = await client.uploadContent(blob);
      return mxc;
    } catch (err) {
      throw translateActionError(err, "upload the image");
    }
  }

  async getGlobalAccountData(
    type: string,
    expectedUserId?: string,
  ): Promise<Record<string, unknown> | null> {
    const client = this.requireClient();
    if (this.session === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const userId = client.getUserId();
    if (userId === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    // Against the CLIENT this method reads with, in the same task — the
    // binding a caller-side check cannot provide.
    if (expectedUserId !== undefined && userId !== expectedUserId) {
      throw DataLayerError.of("Forbidden", "The signed-in account changed");
    }
    try {
      // A RAW request, not `getAccountDataFromServer`: once sync is running,
      // that helper answers from the local store — so account data written on
      // another device moments ago could read stale here, and a save from
      // this device would overwrite it. This endpoint is always the server.
      const content = await client.http.authedRequest<Record<string, unknown>>(
        Method.Get,
        `/user/${encodeURIComponent(userId)}/account_data/${encodeURIComponent(type)}`,
      );
      return content;
    } catch (err) {
      // Absence is null; everything else must NOT read as "never set" — a
      // caller would overwrite data it merely failed to read.
      if ((err as { errcode?: unknown }).errcode === "M_NOT_FOUND") return null;
      throw translateActionError(err, "read account data");
    }
  }

  async setGlobalAccountData(
    type: string,
    content: Record<string, unknown>,
    expectedUserId?: string,
  ): Promise<void> {
    const client = this.requireClient();
    if (this.session === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    // Against the CLIENT this method writes with, in the same task — the
    // binding a caller-side check cannot provide.
    if (expectedUserId !== undefined && client.getUserId() !== expectedUserId) {
      throw DataLayerError.of("Forbidden", "The signed-in account changed");
    }
    try {
      await client.setAccountDataRaw(type as never, content as never);
    } catch (err) {
      throw translateActionError(err, "save account data");
    }
  }

  async setProfileAvatar(image: Blob): Promise<void> {
    const client = this.requireClient();
    // The contract requires a signed-in user. client and session normally move
    // together, but make the invariant explicit (parity with InMemory). Capture
    // the session BEFORE the awaits — it's the one this upload belongs to.
    const session = this.session;
    if (session === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    let mxc: string;
    try {
      ({ content_uri: mxc } = await client.uploadContent(image));
      await client.setAvatarUrl(mxc);
    } catch (err) {
      throw translateActionError(err, "set your profile image");
    }
    // Key off the CLIENT, not the session reference (parity with setDisplayName):
    // a background profile hydration replaces this.session for the SAME login, and
    // a reference check would drop this server-confirmed avatar. A logout (client
    // nulled) or a replacement login (new client) is what must skip — spreading a
    // nulled session would FABRICATE one (resurrecting a signed-out layer), and a
    // successor's would cross accounts.
    if (this.client !== client || this.session === null) return;
    // Store eagerly so currentSession reports it before the User object syncs,
    // then nudge the session query to refetch.
    this.session = { ...this.session, avatarMxc: mxc };
    this.emit({ type: "session.state", state: "online" });
  }

  async setDisplayName(name: string): Promise<void> {
    const client = this.requireClient();
    const session = this.session;
    if (session === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const trimmed = name.trim();
    if (trimmed === "") throw DataLayerError.of("InvalidInput", "Display name can’t be empty");
    try {
      await client.setDisplayName(trimmed);
    } catch (err) {
      throw translateActionError(err, "set your display name");
    }
    // Key off the CLIENT, not the session reference: a background profile
    // hydration (hydrateProfileName) legitimately replaces this.session for the
    // SAME login, and a reference check would make this authoritative,
    // server-confirmed rename silently no-op. A logout (client nulled) or a
    // replacement login (new client) is what must skip — spreading a nulled
    // session would fabricate one; a successor's would cross accounts.
    if (this.client !== client || this.session === null) return;
    this.session = { ...this.session, displayName: trimmed };
    this.emit({ type: "session.state", state: "online" });
  }

  async resolveMedia(mxc: string): Promise<Blob> {
    const client = this.requireClient();
    // Authenticated media: resolve to the authed download URL and fetch it with
    // the access token, returning the bytes as an in-memory Blob (the caller makes
    // an object URL — nothing touches the browser disk cache).
    const url = client.mxcUrlToHttp(mxc, undefined, undefined, undefined, false, true, true);
    if (url === null) throw DataLayerError.of("NotFound", `Unresolvable media: ${mxc}`);
    const token = client.getAccessToken();
    let res: Response;
    try {
      // IL-4: `cache: "no-store"` so the response never lands in the browser's
      // on-disk HTTP cache. Synapse's authenticated-media endpoint returns
      // `Cache-Control: public, …, immutable`, which would otherwise let the
      // browser persist avatars/room images at rest (surviving reload + logout).
      // Don't trust server headers for the at-rest guarantee — enforce it here.
      res = await fetch(url, {
        cache: "no-store",
        ...(token !== null ? { headers: { Authorization: `Bearer ${token}` } } : {}),
      });
    } catch (err) {
      throw DataLayerError.of("NetworkError", "Couldn't load media", {
        recoverable: true,
        context: { cause: String(err) },
      });
    }
    if (!res.ok) throw DataLayerError.of("NotFound", `Media fetch failed (${String(res.status)})`);
    return res.blob();
  }
  async createDm(userId: string): Promise<RoomDTO> {
    const client = this.requireClient();
    if (!userId.trim()) throw DataLayerError.of("InvalidInput", "userId is required");
    // Accept a bare localpart ("bob") — qualify with our home domain.
    const target = qualifyUserId(userId, domainOf(client.getUserId() ?? ""));
    const direct =
      client.getAccountData(EventType.Direct)?.getContent<Record<string, string[]>>() ?? {};
    // Reuse an existing, still-joined DM with this user rather than spawning a
    // duplicate. The SDK store retains rooms we've LEFT, so existence isn't
    // enough — reusing a left room would navigate into one we can't post in
    // ("not in room"). Require joined membership.
    const existing = (direct[target] ?? [])
      .map((id) => client.getRoom(id))
      .find((room): room is Room => room !== null && isJoinedRoom(room, client));
    if (existing) {
      const dto = roomToDto(existing, client);
      this.emit({ type: "room.updated", roomId: dto.id });
      return dto;
    }
    // Reconcile: a joined DM with this user may exist that isn't in our
    // m.direct — e.g. an auto-accepted invite whose m.direct write failed, or a
    // DM started from another client. Match by the DM inviter being the target
    // (the SDK keeps this across our join), heal m.direct, and reuse it rather
    // than spawning a duplicate.
    const joinedDm = client
      .getRooms()
      .find((room) => isJoinedRoom(room, client) && dmInviterOf(room) === target);
    if (joinedDm) {
      try {
        await client.setAccountData(EventType.Direct, {
          ...direct,
          [target]: [...(direct[target] ?? []), joinedDm.roomId],
        });
      } catch {
        // Healing m.direct is best-effort; reuse the room regardless.
      }
      // We've established it's a DM even if m.direct hasn't echoed yet.
      const dto: RoomDTO = { ...roomToDto(joinedDm, client), isDm: true };
      this.emit({ type: "room.updated", roomId: dto.id });
      return dto;
    }
    let roomId: string;
    try {
      ({ room_id: roomId } = await client.createRoom({
        is_direct: true,
        invite: [target],
        preset: Preset.TrustedPrivateChat,
      }));
    } catch (err) {
      // Every other SDK call in this class translates; this one used to leak the
      // raw (server-controlled) MatrixError string straight to the UI.
      throw translateActionError(err, "start this DM");
    }
    // Record it in m.direct so it's recognized as a DM (drives isDm). Best-effort:
    // the room already exists, so a failed bookkeeping write must not fail the
    // whole create — the reconcile branch above and dm-auto-accept heal m.direct
    // later (mirrors how those paths swallow this same write).
    try {
      await client.setAccountData(EventType.Direct, {
        ...direct,
        [target]: [...(direct[target] ?? []), roomId],
      });
    } catch {
      // Swallowed; isDm reconciles on a later createDm / auto-accept.
    }
    // The room may not be in the store synchronously after createRoom; fall back
    // to a minimal DTO so the caller can navigate immediately.
    const room = client.getRoom(roomId);
    const dto: RoomDTO = room ? roomToDto(room, client) : minimalDmDto(roomId, target);
    this.emit({ type: "room.updated", roomId: dto.id });
    return dto;
  }
  async searchUsers(term: string, limit: number): Promise<UserSearchResultDTO[]> {
    const client = this.requireClient();
    requirePositiveLimit(limit);
    const q = term.trim();
    if (!q) return [];
    const me = client.getUserId();
    const found = new Map<string, UserSearchResultDTO>();
    const add = (userId: string, displayName?: string | null, avatarMxc?: string | null) => {
      if (userId === me || found.has(userId) || found.size >= limit) return;
      const name = displayName?.trim() ?? "";
      found.set(userId, {
        userId,
        displayName: name !== "" ? name : localpartOf(userId),
        ...(avatarMxc ? { avatarMxc } : {}),
      });
    };
    try {
      // The homeserver's directory ranks its own matches, so they come first.
      const res = await client.searchUserDirectory({ term: q, limit });
      for (const u of res.results) add(u.user_id, u.display_name, u.avatar_url);
    } catch {
      // Directory unavailable (disabled, rate-limited, offline): fall through
      // to the people this client already knows, so typing still suggests.
    }
    // People from rooms already synced, which a restrictive directory may omit.
    const needle = q.toLowerCase();
    for (const user of client.getUsers()) {
      if (found.size >= limit) break;
      const name = user.displayName ?? "";
      if (user.userId.toLowerCase().includes(needle) || name.toLowerCase().includes(needle)) {
        add(user.userId, name, user.avatarUrl);
      }
    }
    return [...found.values()];
  }
  async searchPublicRooms(
    query: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<PublicRoomDTO>> {
    const client = this.requireClient();
    requirePositiveLimit(limit);
    // Exclude spaces (the "Join room" flow opens a RoomView; a space has no
    // timeline). Spaces get their own discovery via searchPublicSpaces.
    return this.searchDirectory(client, query.trim(), cursor, limit, "rooms");
  }
  async searchPublicSpaces(
    query: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<PublicRoomDTO>> {
    const client = this.requireClient();
    requirePositiveLimit(limit);
    return this.searchDirectory(client, query.trim(), cursor, limit, "spaces");
  }
  /**
   * Shared public-directory query. `kind: "rooms"` asks for non-space rooms
   * (`room_types: [null]`), `"spaces"` for spaces (`room_types: [m.space]`) —
   * filtered server-side so a page can't fill with the wrong type and starve the
   * rest. A client-side guard re-applies the filter for homeservers that ignore
   * `room_types`.
   */
  private async searchDirectory(
    client: MatrixClient,
    term: string,
    cursor: string | null,
    limit: number,
    kind: "rooms" | "spaces",
  ): Promise<Page<PublicRoomDTO>> {
    const filter: { room_types: (RoomType | null)[]; generic_search_term?: string } = {
      room_types: kind === "spaces" ? [RoomType.Space] : [null],
    };
    if (term) filter.generic_search_term = term;
    const res = await client.publicRooms({
      limit,
      ...(cursor !== null ? { since: cursor } : {}),
      filter,
    });
    // Read the enum into a string to keep the comparison clear of
    // no-unsafe-enum-comparison.
    const spaceType: string = RoomType.Space;
    const keep = (roomType: string | undefined): boolean =>
      kind === "spaces" ? roomType === spaceType : roomType !== spaceType;
    const toItems = (chunk: IPublicRoomsChunkRoom[]) =>
      chunk.filter((r) => keep(r.room_type)).map((r) => publicRoomToDto(r, client));
    const localItems =
      cursor === null
        ? [
            ...localPublicDirectoryItems(client, term, kind, this.locallyPublicRoomIds),
            ...(kind === "rooms"
              ? await localSpaceChildDirectoryItems(client, term, Math.max(limit, 100))
              : []),
          ]
        : [];
    const items = mergePublicDirectoryItems(toItems(res.chunk), localItems, limit);
    if (items.length === 0 && term !== "" && cursor === null) {
      const fallback = await client.publicRooms({
        limit: Math.max(limit, 100),
      });
      const fallbackItems = mergePublicDirectoryItems(
        fallback.chunk
          .filter((r) => keep(r.room_type) && publicRoomMatchesTerm(r, term))
          .map((r) => publicRoomToDto(r, client)),
        localItems,
        limit,
      );
      if (fallbackItems.length > 0) return { items: fallbackItems };
    }
    return res.next_batch !== undefined ? { items, nextCursor: res.next_batch } : { items };
  }
  async joinRoom(idOrAlias: string): Promise<RoomDTO> {
    const client = this.requireClient();
    // Accept a bare name ("general") — qualify into an alias on our home domain.
    const target = qualifyRoomQuery(idOrAlias, domainOf(client.getUserId() ?? ""));
    // The requested id/alias is known up front; the canonical room id only after
    // the join resolves, so it's attached via successTarget. A denied/failed join
    // keeps `context.requested` so the attempt is still attributable.
    const room = await this.auditedAction(
      "join this room",
      { action: "join_room", context: { requested: target } },
      async () => {
        try {
          return await client.joinRoom(target);
        } catch (err) {
          // Translate the SDK's MatrixError into a clean, user-facing message
          // rather than leaking the raw "[404] … (http://…)" string. Returned as
          // a DataLayerError, which auditedAction records + rethrows as-is.
          throw translateJoinError(err, target);
        }
      },
      (joined) => ({ roomId: joined.roomId }),
    );
    const dto = roomToDto(room, client);
    // Emit so the room list refreshes with the freshly-joined room without
    // waiting for the next sync to surface it.
    this.emit({ type: "room.updated", roomId: dto.id });
    return dto;
  }
  async leaveRoom(roomId: string): Promise<void> {
    const client = this.requireClient();
    // Idempotent: leaving a room we're not in is a no-op (matches InMemory) — and
    // nothing happened, so it isn't audited.
    if (!client.getRoom(roomId)) return;
    await this.auditedAction(
      "leave this room",
      { action: "leave_room", target: { roomId } },
      async () => {
        // Dropped BEFORE the request: whatever it returns, the user has asked
        // to leave, and a comment arriving in the meantime must not be filed
        // against a room they are on their way out of.
        this.commentHistory.forget(roomId);
        try {
          await client.leave(roomId);
        } catch (err) {
          // A room/invite that's gone server-side 404s on leave too. The
          // membership is effectively gone, so self-heal: best-effort forget to
          // drop it from the local store, then treat the leave as successful —
          // otherwise declining a dead invite would leave it stuck in the rail
          // forever. Only on NotFound; a transient/forbidden error still surfaces
          // (recorded denied/failed) so we don't silently drop a room the user is
          // still in.
          const translated = translateActionError(err, "leave this room");
          if (translated.code !== "NotFound") throw translated;
          try {
            await client.forget(roomId);
          } catch {
            // Best-effort; the room.removed emit below still clears it from the UI.
          }
        }
      },
    );
    // Emit so the list drops the room immediately (the SDK's own removal can
    // lag a sync).
    this.emit({ type: "room.removed", roomId });
  }
  async listInvites(): Promise<RoomInviteDTO[]> {
    const client = this.requireClient();
    // Invited rooms live in the same SDK store as joined ones, distinguished by
    // membership. accept = joinRoom (flips to "join"); decline = leaveRoom.
    return client
      .getRooms()
      .filter((room) => isInvitedRoom(room))
      .map((room) => roomToInviteDto(room, client));
  }
  async getTimeline(roomId: string, before: string | null, limit: number): Promise<TimelineDTO> {
    requirePositiveLimit(limit);
    const { client, room } = this.requireRoom(roomId);
    const timeline = room.getLiveTimeline();
    const myUserId = client.getUserId();

    // Pull older history from the server until we have at least one mappable
    // event before the requested page (so prevCursor is a real, loaded event
    // id) or we hit the room start. Without this, only the ~20 events from
    // initial sync are reachable and "load older" would do nothing.
    await this.backfillTimeline(client, room, timeline, before, limit, myUserId);

    // Hydrate reaction relations for events the server says carry reactions.
    // eventToDto is synchronous and room.relations may be incomplete, so we
    // fully paginate /relations into the cache first; events with no bundled
    // annotation count are skipped to bound the N+1.
    const rawEvents = timeline.getEvents();
    // Session guard for the awaits below: logout/re-login clears the reaction
    // cache for the next session — an in-flight /relations response must not
    // repopulate it (same rule as the encrypted-search crawl). `stale` stops
    // all further seeding; the DTO mapping below is a pure read and stays fine.
    let stale = false;
    for (const e of rawEvents) {
      if (stale) break;
      if (bundledAnnotations(e).length === 0) continue;
      const targetId = e.getId();
      if (!targetId || this.reactionCache.entry(targetId).complete) continue;
      let from: string | undefined;
      do {
        const page = await client.relations(
          room.roomId,
          targetId,
          "m.annotation",
          "m.reaction",
          from === undefined ? {} : { from },
        );
        if (this.client !== client) {
          stale = true;
          break;
        }
        for (const r of page.events) {
          const mapped = reactionFromEvent(r);
          if (mapped) this.reactionCache.seedReaction(mapped.targetId, mapped.reaction);
        }
        from = page.nextBatch ?? undefined;
      } while (from);
      if (!stale) this.reactionCache.markComplete(targetId);
    }

    // Map to EventDTO (non-message events drop out as null), sorted oldest→
    // newest, then take the `limit` events ending at the `before` cursor.
    const allEvents = this.timelineDtos(rawEvents, room, myUserId);
    const cutoff = resolveBeforeIndex(allEvents, before);
    const start = Math.max(0, cutoff - limit);
    const sliced = allEvents.slice(start, cutoff);
    // Decorate the returned page with authenticity shields (E2EE) — only the
    // sliced events, so the cost stays bounded by the page size.
    await this.shieldTracker.attachShields(client, room, rawEvents, sliced);

    return {
      roomId,
      events: sliced,
      // `start > 0` means older events are already loaded before this page;
      // backfillTimeline guarantees that whenever the server still has history,
      // so `start === 0` reliably means "room start" → no further pagination.
      prevCursor: start > 0 ? (allEvents[start - 1]?.id ?? null) : null,
      nextCursor: cutoff < allEvents.length ? (allEvents[cutoff]?.id ?? null) : null,
    };
  }

  async getReadMarker(roomId: string): Promise<string | null> {
    const { client, room } = this.requireRoom(roomId);
    const myUserId = client.getUserId();
    return myUserId !== null ? readUpTo(room, myUserId) : null;
  }
  async sendMessage(roomId: string, content: SendContentDTO, txnId: string): Promise<EventDTO> {
    // Validation throws synchronously so callers see typed AppErrors for
    // the "didn't get to the wire" cases. Past validation, the contract
    // says we return a pending optimistic DTO immediately and reconcile
    // through the `timeline.event` stream — see below.
    if (!txnId) {
      throw DataLayerError.of("InvalidInput", "txnId is required");
    }
    if (!content.plain.trim()) {
      throw DataLayerError.of("InvalidInput", "Cannot send an empty message");
    }
    const client = this.client;
    const session = this.session;
    if (!client || !session) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const room = client.getRoom(roomId);
    if (!room) {
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`, {
        context: { roomId },
      });
    }

    // Remember OUR txn id so the sent_in_clear shield can recognise this message's own
    // local echo (which reads as cleartext) without trusting the server's echoed txn_id (N2).
    this.shieldTracker.recordOwnTxn(txnId);

    // Plain text only (see SendContentDTO): no formatted_body / HTML is sent.
    const sdkContent = { msgtype: "m.text", body: content.plain };

    // Optimistic-send contract (data-layer.ts:80–86): kick the SDK call
    // off without awaiting, then return a pending DTO right away. The
    // SDK adds a local echo to the timeline synchronously, fires
    // RoomEvent.Timeline (bridged as timeline.event status=pending), and
    // then fires RoomEvent.LocalEchoUpdated on server ack / failure
    // (bridged as a second timeline.event with status=sent/failed and
    // the same txnId for reconciliation). Awaiting here would block the
    // optimistic UI behind a network round trip and break the contract.
    //
    // The .catch swallows the rejection so it doesn't bubble as an
    // unhandled promise rejection — the underlying error already surfaces
    // through LocalEchoUpdated's NOT_SENT path (event.status + event.error),
    // and eventToDto carries it into the failure field on the emitted
    // timeline.event.
    void (
      client.sendMessage as (a: string, b: unknown, c: string) => Promise<{ event_id: string }>
    )(roomId, sdkContent, txnId).catch(() => undefined);

    return {
      // `local:` prefix per the contract: this id is distinguishable from a
      // canonical event id until the SDK swaps it in via LocalEchoUpdated.
      id: `local:${txnId}`,
      roomId,
      senderId: session.userId,
      senderDisplayName: session.displayName,
      ts: Date.now(),
      content: { kind: "text", plain: content.plain },
      reactions: [],
      status: "pending",
      txnId,
    };
  }

  /**
   * Locate an unsent local echo by its transaction id. With the default
   * (chronological) pending-event ordering the echo lives in the live timeline
   * with a non-null, non-SENT status, so we scan there rather than
   * `getPendingEvents()` (which is only populated under Detached ordering).
   */
  private findPendingEvent(roomId: string, txnId: string) {
    const client = this.requireClient();
    const room = client.getRoom(roomId);
    const target = room
      ?.getLiveTimeline()
      .getEvents()
      .find((e) => e.getTxnId() === txnId && e.status !== null && e.status !== EventStatus.SENT);
    if (!room || !target) {
      throw DataLayerError.of("NotFound", `No unsent message for txn: ${txnId}`, {
        context: { roomId, txnId },
      });
    }
    return { client, room, target };
  }

  async resendMessage(roomId: string, txnId: string): Promise<void> {
    const { client, room, target } = this.findPendingEvent(roomId, txnId);
    // resendEvent reuses the same local echo (same txnId), flipping it back to
    // SENDING then SENT; the bridge forwards both as timeline.event.
    try {
      await client.resendEvent(target, room);
    } catch (err) {
      throw translateActionError(err, "resend this message");
    }
  }

  async cancelMessage(roomId: string, txnId: string): Promise<void> {
    const { client, target } = this.findPendingEvent(roomId, txnId);
    // Removes the echo + fires LocalEchoUpdated(cancelled); the bridge forwards
    // it so the timeline page refetches and the bubble disappears.
    client.cancelPendingEvent(target);
  }

  async editMessage(roomId: string, eventId: string, content: SendContentDTO): Promise<EventDTO> {
    if (!content.plain.trim())
      throw DataLayerError.of("InvalidInput", "Cannot send an empty message");
    const session = this.session;
    if (!session) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const { client, room } = this.requireRoom(roomId);
    const target = room.findEventById(eventId);
    if (!target)
      throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`, { context: { eventId } });
    if (target.getSender() !== session.userId) {
      throw DataLayerError.of("Forbidden", "You can only edit your own messages", {
        context: { eventId },
      });
    }

    // Capture the pre-edit DTO so the returned EventDTO carries the original
    // content (for "view original" later); read before sending so the local
    // echo hasn't replaced the content yet.
    const before = eventToDto(target, room, this.reactionCache, session.userId, client.baseUrl);

    // Plain text only (see SendContentDTO): no formatted_body / HTML.
    const newContent = { msgtype: "m.text", body: content.plain };
    // m.replace: the top-level body is a "* "-prefixed fallback for clients that
    // don't render edits; m.new_content holds the real replacement.
    const editContent = {
      msgtype: "m.text",
      body: `* ${content.plain}`,
      "m.new_content": newContent,
      "m.relates_to": { rel_type: RelationType.Replace, event_id: eventId },
    };
    // The SDK's RoomMessageEventContent is an XOR union that's painful to
    // satisfy from a literal (and isn't exported from the package root), so we
    // assert at this one SDK boundary. `as never` keeps the cast lint-clean
    // (it changes the type, unlike a no-op assertion) without pulling in `any`.
    try {
      // Issue + remember our own txn id (N2): an edit's local echo also reads as cleartext in
      // an encrypted room, so the shield must recognise it as ours via a txnId we control, not
      // the server's echoed one.
      const editTxnId = client.makeTxnId();
      this.shieldTracker.recordOwnTxn(editTxnId);
      await client.sendEvent(roomId, EventType.RoomMessage, editContent as never, editTxnId);
    } catch (err) {
      throw translateActionError(err, "edit this message");
    }

    return {
      ...(before ?? {
        id: eventId,
        roomId,
        senderId: session.userId,
        senderDisplayName: session.displayName,
        ts: target.getTs(),
        reactions: [],
        status: "sent" as const,
      }),
      id: eventId,
      content: { kind: "text", plain: content.plain },
      edit: { editedAt: Date.now(), ...(before ? { original: before.content } : {}) },
    };
  }
  async redactMessage(roomId: string, eventId: string, reason: string | null): Promise<void> {
    const { client, room } = this.requireRoom(roomId);
    if (!room.findEventById(eventId))
      throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`, { context: { eventId } });
    // No ownership preflight: the homeserver authorizes (you can always redact
    // your own; moderators redact others via power levels). M2 gates the UI to
    // own messages; the admin "redact others" surface lands in M4.
    try {
      await client.redactEvent(
        roomId,
        eventId,
        undefined,
        reason !== null ? { reason } : undefined,
      );
    } catch (err) {
      throw translateActionError(err, "delete this message");
    }
  }
  /** Resolve a signed-in client + the room, or throw NotAuthenticated/NotFound. */
  /** The signed-in SDK client, or throw NotAuthenticated. The single guard every
   * client-touching method funnels through. */
  private requireClient(): MatrixClient {
    if (!this.client) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    return this.client;
  }

  private requireRoom(roomId: string): { client: MatrixClient; room: Room } {
    const client = this.requireClient();
    const room = client.getRoom(roomId);
    if (!room)
      throw DataLayerError.of("NotFound", `Unknown room: ${roomId}`, { context: { roomId } });
    return { client, room };
  }

  /**
   * Like {@link requireRoom} but rejects when the id is a normal room, not a
   * Space — keeps the space methods (getSpaceTree / add / removeRoomFromSpace)
   * in parity with InMemory, which only resolves ids from its spaces map.
   */
  private requireSpace(spaceId: string): { client: MatrixClient; room: Room } {
    const { client, room } = this.requireRoom(spaceId);
    if (!isSpace(room))
      throw DataLayerError.of("NotFound", `Unknown space: ${spaceId}`, { context: { spaceId } });
    return { client, room };
  }

  /** Map raw timeline events to message DTOs, oldest→newest (non-messages drop out). */
  private timelineDtos(
    rawEvents: ReturnType<EventTimeline["getEvents"]>,
    room: Room,
    myUserId: string | null,
  ): EventDTO[] {
    return rawEvents
      .map((e) => eventToDto(e, room, this.reactionCache, myUserId, this.client?.baseUrl))
      .filter((dto): dto is EventDTO => dto !== null)
      .sort((a, b) => a.ts - b.ts);
  }

  /**
   * Page older history into `timeline` until there is at least one mappable
   * event before the requested page (`cutoff > limit`) or the room start is
   * reached. The extra event is what makes `prevCursor` a real, loaded event id
   * rather than a guess. Bounded by `MAX_BACKFILL_PAGES` and a no-progress guard
   * so a run of non-message events can't spin the loop.
   */
  private async backfillTimeline(
    client: MatrixClient,
    room: Room,
    timeline: EventTimeline,
    before: string | null,
    limit: number,
    myUserId: string | null,
  ): Promise<void> {
    const MAX_BACKFILL_PAGES = 20;
    let lastRawLen = -1;
    for (let i = 0; i < MAX_BACKFILL_PAGES; i++) {
      const all = this.timelineDtos(timeline.getEvents(), room, myUserId);
      if (resolveBeforeIndex(all, before) > limit) return;
      if (timeline.getPaginationToken(EventTimeline.BACKWARDS) === null) return;
      const rawLen = timeline.getEvents().length;
      if (rawLen === lastRawLen) return;
      lastRawLen = rawLen;
      await client.paginateEventTimeline(timeline, { backwards: true, limit });
    }
  }

  /**
   * Find the ids of the current user's own, non-redacted `m.reaction` events for
   * `(eventId, emoji)` by fully paginating `/relations`. Returns every match so
   * callers can dedupe (add) or clear stray duplicate self-annotations (remove).
   */
  private async findSelfReactionIds(
    client: MatrixClient,
    roomId: string,
    eventId: string,
    emoji: string,
  ): Promise<string[]> {
    const myUserId = client.getUserId();
    let from: string | undefined;
    const mine: string[] = [];
    do {
      const page = await client.relations(
        roomId,
        eventId,
        "m.annotation",
        "m.reaction",
        from === undefined ? {} : { from },
      );
      for (const r of page.events) {
        const id = r.getId();
        if (r.getSender() === myUserId && !r.isRedacted() && r.getRelation()?.key === emoji && id) {
          mine.push(id);
        }
      }
      from = page.nextBatch ?? undefined;
    } while (from);
    return mine;
  }

  async addReaction(roomId: string, eventId: string, emoji: string): Promise<void> {
    if (!emoji.trim()) throw DataLayerError.of("InvalidInput", "emoji is required");
    const { client, room } = this.requireRoom(roomId);
    if (!room.findEventById(eventId))
      throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`, { context: { eventId } });
    // The dup-guard /relations lookup is inside the try too: a failed lookup
    // (network/server/permission) must translate like the send, not leak the raw
    // SDK error.
    try {
      // Duplicate guard: reacting again with an emoji I already used is a no-op.
      // Matrix rejects duplicate annotations server-side, so a repeated picker
      // selection would otherwise surface as an error.
      const existing = await this.findSelfReactionIds(client, roomId, eventId, emoji);
      if (existing.length > 0) return;
      await client.sendEvent(roomId, EventType.Reaction, {
        "m.relates_to": { rel_type: RelationType.Annotation, event_id: eventId, key: emoji },
      });
    } catch (err) {
      throw translateActionError(err, "add this reaction");
    }
  }

  async removeReaction(roomId: string, eventId: string, emoji: string): Promise<void> {
    if (!emoji.trim()) throw DataLayerError.of("InvalidInput", "emoji is required");
    const { client, room } = this.requireRoom(roomId);
    if (!room.findEventById(eventId))
      throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`, { context: { eventId } });
    // The /relations lookup is inside the try too, so a failed lookup translates
    // like the redact rather than leaking the raw SDK error.
    try {
      // Redact every matching self reaction (older clients/races can leave dupes).
      const mine = await this.findSelfReactionIds(client, roomId, eventId, emoji);
      for (const id of mine) await client.redactEvent(roomId, id);
    } catch (err) {
      throw translateActionError(err, "remove this reaction");
    }
  }
  async markRead(
    roomId: string,
    eventId: string,
    options?: { receiptType?: "read" | "read.private" },
  ): Promise<void> {
    const { client, room } = this.requireRoom(roomId);
    const event = room.findEventById(eventId);
    if (!event) {
      throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`, {
        context: { roomId, eventId },
      });
    }
    // The SDK posts the receipt and fires RoomEvent.Receipt, which the bridge
    // forwards as room.updated → the unread badge clears. A private receipt
    // (m.read.private) clears locally without publishing the read position.
    await client.sendReadReceipt(
      event,
      options?.receiptType === "read.private" ? ReceiptType.ReadPrivate : ReceiptType.Read,
    );
  }
  async getTyping(roomId: string): Promise<TypingDTO> {
    const { client, room } = this.requireRoom(roomId);
    // The SDK tracks typing per member from the m.typing ephemeral event
    // (RoomState.setTypingEvent); REPLACE semantics come free — the member
    // set IS the current list. The SDK's member list may be partial under
    // lazy loading; the bridge emits the same shape on every change, so a
    // subscriber never relies on this read for liveness.
    const userIds = room
      .getMembers()
      .filter((member) => member.typing)
      .map((member) => member.userId);
    return { roomId, userIds, updatedTs: lastTypingObservation(client, roomId) };
  }

  async setTyping(roomId: string, typing: boolean): Promise<void> {
    const { client } = this.requireRoom(roomId);
    // 30s timeout per the spec's re-send guidance: the caller re-sends while
    // the user keeps typing and sends `false` when they stop.
    await client.sendTyping(roomId, typing, 30_000);
  }

  async search(
    query: SearchQueryDTO,
    cursor: string | null,
    limit: number,
  ): Promise<Page<SearchHitDTO>> {
    // Delegated to WebSearchService (A5); requireClient here so a signed-out call fails the same.
    return this.searchService.search(this.requireClient(), query, cursor, limit);
  }

  async listMembers(
    roomId: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<MemberDTO>> {
    requirePositiveLimit(limit);
    const { client, room } = this.requireRoom(roomId);
    await ensureMembersLoaded(room); // full list under lazy-loading
    return paginate(membersToDtos(room, client), cursor, limit);
  }
  async listBannedMembers(
    roomId: string,
    cursor: string | null,
    limit: number,
  ): Promise<Page<MemberDTO>> {
    requirePositiveLimit(limit);
    const { client, room } = this.requireRoom(roomId);
    await ensureMembersLoaded(room); // banned members are part of the lazy list
    return paginate(bannedMembersToDtos(room, client), cursor, limit);
  }
  async getPowerLevels(roomId: string): Promise<PowerLevelsDTO> {
    const { client, room } = this.requireRoom(roomId);
    return powerLevelsToDto(room, client);
  }
  // ─── Boards ────────────────────────────────────────────────────────────

  async listBoardEvents(roomId: string): Promise<BoardStateEventDTO[]> {
    const { room } = this.requireRoom(roomId);
    const state = room.getLiveTimeline().getState(EventTimeline.FORWARDS);
    const events = state?.getStateEvents(BOARD_STATE_EVENT_TYPE) ?? [];
    const out: BoardStateEventDTO[] = [];
    for (const event of events) {
      const boardId = event.getStateKey();
      if (boardId == null || !isValidBoardId(boardId)) continue;
      // Fully parsed, never cast. Any member may write this event once the room
      // opts in, so a partial check lets one client poison everyone's
      // catalogue. Parsing also returns a fresh object rather than aliasing the
      // SDK's live state content.
      const content = parseBoardEventContent(event.getContent<Record<string, unknown>>());
      if (!content) continue;
      out.push({ boardId, content });
    }
    return out;
  }

  async putBoardEvent(
    roomId: string,
    boardId: string,
    content: BoardEventContentDTO,
  ): Promise<void> {
    const { client } = this.requireRoom(roomId);
    // Matrix accepts "" as a state key, so a blank id would be a SUCCESSFUL
    // write that then vanishes from every listing.
    if (!isValidBoardId(boardId)) {
      throw DataLayerError.of("InvalidInput", "A board id is required");
    }
    // Parsed before sending, so this adapter refuses exactly what Tauri's serde
    // would refuse — and what leaves here is a normalised copy rather than the
    // caller's object.
    const parsed = parseBoardEventContent(content);
    if (!parsed) throw DataLayerError.of("InvalidInput", "Malformed board content");
    await client.sendStateEvent(roomId, BOARD_STATE_EVENT_TYPE, parsed, boardId);
    // Also arrives via sync, but emitting here refreshes an open board list
    // immediately. Structural, so no `changed` field.
    this.emit({ type: "room.updated", roomId });
  }

  // ─── Workspace (CryptPad) documents ────────────────────────────────────────
  // All custody and authorization lives in `workspace-gateway`. This layer is a
  // thin client: it holds no document bytes, no session keys and no ACL, and it
  // makes no authorization decisions of its own. The gateway re-grades every
  // release and every write, so nothing here may cache a verdict.

  private requireWorkspace(): WorkspaceGatewayClient {
    this.workspaceClient ??= createWorkspaceGatewayClient({
      origin: this.workspaceGatewayUrl,
      // Read at call time, never captured: the token changes across logins, and a
      // captured one would outlive the session that owned it.
      accessToken: () => this.client?.getAccessToken() ?? null,
    });
    return this.workspaceClient;
  }

  async listWorkspaceDocs(): Promise<WorkspaceDocDTO[]> {
    this.requireClient();
    return this.requireWorkspace().listDocs();
  }

  async listWorkspaceDocsForRoom(roomId: string): Promise<WorkspaceDocDTO[]> {
    this.requireClient();
    // Filtered by the gateway. An earlier version walked each document's ACL from
    // here, which silently dropped every document this user does not OWN — only an
    // owner may read an ACL — so a room showed a member nothing that was shared
    // with them.
    return this.requireWorkspace().listDocs(roomId);
  }

  async createWorkspaceDoc(
    kind: WorkspaceDocKind,
    title: string,
    sessionKey: string,
  ): Promise<WorkspaceDocDTO> {
    const client = this.requireClient();
    const created = await this.requireWorkspace().createDoc(kind, title, sessionKey);
    return { ...created, owner: client.getUserId() ?? "" };
  }

  async openWorkspaceDoc(docId: string, shareToken?: string): Promise<WorkspaceDocContentDTO> {
    this.requireClient();
    return this.requireWorkspace().openDoc(docId, shareToken);
  }

  async saveWorkspaceDoc(docId: string, content: Uint8Array, shareToken?: string): Promise<void> {
    this.requireClient();
    await this.requireWorkspace().saveDoc(docId, content, shareToken);
    this.emit({ type: "workspace.updated" });
  }

  async setWorkspaceSessionKey(
    docId: string,
    key: string,
    previous: string | null,
  ): Promise<string> {
    this.requireClient();
    return this.requireWorkspace().setSessionKey(docId, key, previous);
  }

  async renameWorkspaceDoc(docId: string, title: string): Promise<void> {
    this.requireClient();
    await this.requireWorkspace().update(docId, { title });
    this.emit({ type: "workspace.updated" });
  }

  async setWorkspaceDocLifecycle(docId: string, lifecycle: "active" | "archived"): Promise<void> {
    this.requireClient();
    await this.requireWorkspace().update(docId, { lifecycle });
    this.emit({ type: "workspace.updated" });
  }

  async listWorkspaceAcl(docId: string): Promise<WorkspaceAclEntryDTO[]> {
    this.requireClient();
    return this.requireWorkspace().listAcl(docId);
  }

  async grantWorkspaceAccess(
    docId: string,
    principal: WorkspacePrincipalDTO,
    capability: WorkspaceCapability,
  ): Promise<WorkspaceGrantResultDTO> {
    this.requireClient();
    const result = await this.requireWorkspace().grant(docId, principal, capability);
    this.emit({ type: "workspace.updated" });
    return result;
  }

  async revokeWorkspaceAccess(docId: string, principal: WorkspacePrincipalDTO): Promise<void> {
    this.requireClient();
    await this.requireWorkspace().revoke(docId, principal);
    this.emit({ type: "workspace.updated" });
  }

  async boardsEnabled(roomId: string, level: number, managerLevel?: number): Promise<boolean> {
    // requireRoom throws NotFound for an unknown room, keeping "unknown" and
    // "not opted in" distinct answers.
    const { room } = this.requireRoom(roomId);
    const content = this.powerLevelsContent(room);
    // EXPLICIT entries only — no `state_default` fallback.
    //
    // Falling back answers "may this level write?", which is a permission
    // question, not "has this room opted in?". A fresh room happens to require
    // 50 for any state event, so a level-50 policy would read as already
    // enabled and skip the opt-in nobody performed.
    return (
      BOARD_EVENT_TYPES.every((type) => content.events?.[type] === level) &&
      // The ceremony overrides are part of what "enabled" MEANS now. A room
      // provisioned by a release predating them — or under a different
      // manager threshold — reads as needing setup again, which re-offers
      // the enable action: the only actor with the authority to change the
      // entries. Without this, such a room keeps its Retro surface while
      // castVote refuses every ordinary member, and no path ever repairs it.
      Object.entries(this.ceremonyOverrides(managerLevel)).every(
        ([type, value]) => content.events?.[type] === value,
      )
    );
  }

  /** The ceremony entries `enableBoards` writes and `boardsEnabled` expects. */
  private ceremonyOverrides(managerLevel: number | undefined): Readonly<Record<string, number>> {
    return ceremonyPowerLevelOverrides(
      managerLevel ?? DEFAULT_BOARD_CAPABILITY_CONFIG.managerPowerLevel,
    );
  }

  async enableBoards(roomId: string, level: number, managerLevel?: number): Promise<void> {
    const { client, room } = this.requireRoom(roomId);
    const content = this.powerLevelsContent(room);
    // Read-modify-write. Constructing this event from scratch would drop
    // `users`, `redact` and every other key, breaking moderation room-wide.
    // Both board types at the deployment's threshold — provisioning at
    // `users_default` would let any member write board state however
    // restrictive the deployment's own policy is.
    const granted = {
      ...Object.fromEntries(BOARD_EVENT_TYPES.map((type) => [type, level])),
      // The ceremony overrides ride the SAME opt-in act: votes are state
      // events every participant must be able to write, and nobody later in
      // the flow has the authority to apply them — a retro facilitator holds
      // board-manage rights, not power over m.room.power_levels. Without
      // this, castVote refuses every ordinary member. The session record
      // lands at the deployment's MANAGER threshold, so the room refuses
      // exactly what the UI's canManage refuses.
      ...this.ceremonyOverrides(managerLevel),
    };
    await client.sendStateEvent(
      roomId,
      EventType.RoomPowerLevels,
      { ...content, events: { ...content.events, ...granted } },
      "",
    );
    this.emit({ type: "room.updated", roomId, changed: "permissions" });
  }

  /**
   * `windows` windows of a room's comments from `/messages`, walking backwards.
   *
   * `PAGES_PER_WINDOW` rather than one: a page is a hundred timeline events,
   * and in an encrypted room almost all of them are ordinary messages — the
   * server cannot filter comments out, so a single page of a chatty room can
   * contain none at all and a window of one page would offer the reader an
   * empty "load older" step for every quiet stretch.
   *
   * More than one window only for a REBUILD, which re-walks as far back as the
   * reader had paged. That is one crawl rather than a sequence of them, so the
   * only continuation it publishes is the one at the end of the whole walk.
   */
  private crawlWindow(
    roomId: string,
    from: string | undefined,
    windows: number,
    signal: AbortSignal,
  ) {
    const { client, room } = this.requireRoom(roomId);
    return crawlBoardComments(client, roomId, room.hasEncryptionStateEvent(), {
      bound: { kind: "window", pages: PAGES_PER_WINDOW * Math.max(windows, 1) },
      signal,
      ...(from === undefined ? {} : { from }),
    });
  }

  /**
   * The room's comments as the CACHE holds them, loading a window if it has
   * none.
   *
   * Not the loaded timeline: that window is whatever the user happens to have
   * scrolled, it moves under the board surface, and it says nothing about what
   * is older. The cache walks `/messages` deliberately, holds what it walked,
   * and reports whether it reached the start.
   */
  async listBoardComments(roomId: string): Promise<BoardCommentHistoryDTO> {
    return held(await this.commentHistory.read(roomId));
  }

  async loadOlderBoardComments(roomId: string): Promise<BoardCommentHistoryDTO> {
    return held(await this.commentHistory.extend(roomId));
  }

  /**
   * Tells the history a room's comments have moved on.
   *
   * The top-up reads the loaded timeline, so this costs no request — but it has
   * to happen, because the cache serves what it holds and a comment that
   * arrived after the last look is not in it. Rooms the cache is not holding
   * are ignored inside `refresh`, so a signal about a room nobody opened leaves
   * nothing behind.
   *
   * Failures are swallowed: the room stays marked stale, so the next read tries
   * again — and nothing here has a caller to report to.
   */
  private markCommentsStale(roomId: string): void {
    void this.commentHistory.refresh(roomId).catch(() => undefined);
  }

  /** The comments already in the loaded timeline, for the cache's top-ups. */
  private timelineComments(roomId: string): BoardCommentEventDTO[] {
    const { room } = this.requireRoom(roomId);
    const out: BoardCommentEventDTO[] = [];
    // The LOADED timeline only, and deliberately: this is the TOP-UP source.
    // Whatever has arrived since the cache last looked is in the timeline the
    // client is already syncing, so bringing a room current costs no request at
    // all. Reaching further back is the crawler's job, not this one's.
    for (const event of room.getLiveTimeline().getEvents()) {
      if (event.getType() !== BOARD_COMMENT_EVENT_TYPE) continue;
      if (event.isRedacted()) continue;
      // SERVER-CONFIRMED only. A local echo carries a temporary id, and this
      // cache snapshots ids rather than holding the SDK's event objects — so
      // the echo's placeholder id was frozen here while the SDK went on to
      // replace it in place with the real one, and the sync then added the
      // same comment a second time under its true id. The thread showed two
      // and a sign-out "fixed" it, which is what a cache-only duplicate looks
      // like. Nothing is lost by waiting: the sync echo arrives on the same
      // room update that refreshes this cache.
      if (event.status !== null) continue;
      const eventId = event.getId();
      const sender = event.getSender();
      if (eventId == null || sender == null) continue;
      // The TIMESTAMP is untrusted too, and it is what the comment order is
      // built on. A fraction, an infinity or a value past MAX_SAFE_INTEGER
      // makes that order partial, so the event is dropped like any other
      // malformed one.
      const ts = event.getTs();
      if (!isValidCommentTimestamp(ts)) continue;
      // Untrusted: `events_default` is 0, so anyone in the room may send one.
      const content = parseBoardCommentContent(event.getContent<Record<string, unknown>>());
      if (content) out.push({ eventId, sender, ts, content });
    }
    return out;
  }

  async sendBoardComment(roomId: string, content: BoardCommentContentDTO): Promise<string> {
    const { client } = this.requireRoom(roomId);
    const wire = boardCommentWire(content);
    if (!parseBoardCommentContent(wire)) {
      throw DataLayerError.of("InvalidInput", "Malformed comment content");
    }
    try {
      const { event_id: eventId } = await client.sendEvent(
        roomId,
        BOARD_COMMENT_EVENT_TYPE as never,
        wire as never,
      );
      // Marked stale BEFORE the signal, so a listener that re-lists as a result
      // gets a history that already knows it has moved on.
      this.markCommentsStale(roomId);
      // Its OWN kind — see the in-memory layer for why neither "activity" nor
      // structural will do.
      this.emit({ type: "room.updated", roomId, changed: "comments" });
      return eventId;
    } catch (err) {
      throw translateActionError(err, "post the comment");
    }
  }

  async listBoardThumbnails(roomId: string): Promise<BoardThumbnailEventDTO[]> {
    const { room } = this.requireRoom(roomId);
    const state = room.getLiveTimeline().getState(EventTimeline.FORWARDS);
    const out: BoardThumbnailEventDTO[] = [];
    for (const event of state?.getStateEvents(BOARD_THUMBNAIL_EVENT_TYPE) ?? []) {
      const boardId = event.getStateKey();
      if (boardId == null || !isValidBoardId(boardId)) continue;
      // Untrusted: any member may write this once the room opts in. Parsed by
      // the shared parser so every adapter accepts exactly the same values.
      const content = parseBoardThumbnailContent(event.getContent<Record<string, unknown>>());
      if (content) out.push({ boardId, content });
    }
    return out;
  }

  async putBoardThumbnail(
    roomId: string,
    boardId: string,
    content: BoardThumbnailContentDTO,
  ): Promise<void> {
    const { client } = this.requireRoom(roomId);
    if (!isValidBoardId(boardId)) {
      throw DataLayerError.of("InvalidInput", "A board id is required");
    }
    const parsed = parseBoardThumbnailContent(content);
    if (!parsed) throw DataLayerError.of("InvalidInput", "Malformed thumbnail content");
    await client.sendStateEvent(roomId, BOARD_THUMBNAIL_EVENT_TYPE, parsed, boardId);
    this.emit({ type: "room.updated", roomId });
  }

  async boardSyncTicket(boardId: string): Promise<string> {
    // The board id names the room whose access control applies. Refused rather
    // than guessed at: choosing a boundary would be choosing which room governs
    // the board.
    const roomId = scopeOf(boardId);
    if (roomId === null) throw DataLayerError.of("InvalidInput", `Not a board id: ${boardId}`);

    // Proves the room is one we are in before a credential leaves the browser.
    const { client } = this.requireRoom(roomId);
    const token = client.getAccessToken();
    if (token === null) throw DataLayerError.of("NotAuthenticated", "No access token");

    let res: Response;
    try {
      res = await fetch(`${this.jamSyncUrl}/ticket`, {
        method: "POST",
        // In a HEADER. A query parameter would be logged by proxies, kept in
        // history and forwarded in `Referer`; the relay refuses that form for the
        // same reason.
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ boardId }),
        cache: "no-store",
      });
    } catch (err) {
      throw DataLayerError.of("NetworkError", "Couldn't reach the board sync service", {
        recoverable: true,
        context: { cause: String(err) },
      });
    }

    if (res.status === 403) {
      throw DataLayerError.of("Forbidden", "You cannot open that board");
    }
    if (res.status === 401) {
      throw DataLayerError.of("NotAuthenticated", "The board sync service rejected the session");
    }
    if (res.status === 410) {
      // The relay's answer for a deleted board. Terminal: reconnect logic acts on
      // a recoverable error by asking again, so classifying this as an outage
      // would retry forever and describe a deletion as a service fault.
      throw DataLayerError.of("NotFound", "That board was deleted");
    }
    if (!res.ok) {
      // Everything else is the service not answering — including its own 503 for
      // a homeserver it could not reach. Recoverable, so a reconnect retries
      // rather than the UI reporting a permission problem.
      throw DataLayerError.of("NetworkError", `Board sync service returned ${String(res.status)}`, {
        recoverable: true,
      });
    }

    const body: unknown = await res.json().catch(() => null);
    const ticket =
      typeof body === "object" && body !== null ? (body as { ticket?: unknown }).ticket : undefined;
    if (typeof ticket !== "string" || ticket === "") {
      throw DataLayerError.of("NetworkError", "Board sync service returned no ticket", {
        recoverable: true,
      });
    }
    return ticket;
  }

  async designTicket(boardId: string): Promise<DesignTicket> {
    // Mirrors boardSyncTicket: the board id names the governing room, we prove
    // membership before the credential leaves the browser, and the access token
    // rides an Authorization header (never a query parameter).
    const roomId = scopeOf(boardId);
    if (roomId === null) throw DataLayerError.of("InvalidInput", `Not a board id: ${boardId}`);

    const { client } = this.requireRoom(roomId);
    const token = client.getAccessToken();
    if (token === null) throw DataLayerError.of("NotAuthenticated", "No access token");

    // The design service answers 424 while it is still being admitted to the
    // board's room: Chat has invited its service account but the gateway has not
    // yet accepted — a brief race on a room's FIRST design board. It is transient
    // and distinct from a 503 outage, so retry with backoff before surfacing it;
    // by the next attempt the invite has landed and the gateway joins on the mint.
    const PROVISION_BACKOFF_MS = [300, 700, 1500];
    let res: Response;
    for (let attempt = 0; ; attempt += 1) {
      try {
        res = await fetch(this.designMintUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ boardId }),
          cache: "no-store",
        });
      } catch (err) {
        throw DataLayerError.of("NetworkError", "Couldn't reach the design service", {
          recoverable: true,
          context: { cause: String(err) },
        });
      }
      if (res.status !== 424 || attempt >= PROVISION_BACKOFF_MS.length) break;
      await new Promise((resolve) => setTimeout(resolve, PROVISION_BACKOFF_MS[attempt]));
    }

    if (res.status === 403) throw DataLayerError.of("Forbidden", "You cannot open that board");
    if (res.status === 401) {
      throw DataLayerError.of("NotAuthenticated", "The design service rejected the session");
    }
    if (res.status === 424) {
      // Still not admitted after the retries. The gateway's background sweep will
      // join shortly, so this is worth reopening rather than a hard failure.
      throw DataLayerError.of(
        "NetworkError",
        "The design service is being added to this room — try opening the board again in a moment",
        { recoverable: true },
      );
    }
    if (!res.ok) {
      throw DataLayerError.of("NetworkError", `Design service returned ${String(res.status)}`, {
        recoverable: true,
      });
    }

    const body: unknown = await res.json().catch(() => null);
    const ticket = asString(body, "ticket");
    const expiresAt =
      typeof body === "object" && body !== null
        ? (body as { expiresAt?: unknown }).expiresAt
        : undefined;
    const target =
      typeof body === "object" && body !== null ? (body as { target?: unknown }).target : undefined;
    const fileId = asString(target, "fileId");
    const pageId = asString(target, "pageId");
    const teamId = asString(target, "teamId");
    if (
      ticket === undefined ||
      typeof expiresAt !== "number" ||
      fileId === undefined ||
      pageId === undefined ||
      teamId === undefined
    ) {
      throw DataLayerError.of("NetworkError", "Design service returned an incomplete ticket", {
        recoverable: true,
      });
    }
    return { ticket, expiresAt, target: { fileId, pageId, teamId } };
  }

  async forgeSession(forgeOrigin: string): Promise<ForgeSession> {
    // The global "all git" view. Like designTicket's mint: the Matrix access
    // token proves who we are and leaves only as a Bearer header; the gateway
    // answers by setting the HttpOnly ticket cookie the embedded forge then
    // carries on the FORGE origin.
    const client = this.requireClient();
    const token = client.getAccessToken();
    if (token === null) throw DataLayerError.of("NotAuthenticated", "No access token");

    // The forge is a DIFFERENT origin (isolation), so this is the one — and only —
    // credentialed cross-origin request: `credentials: "include"` so the gateway's
    // Set-Cookie lands on the forge origin. The URL is built from the pinned,
    // pre-validated forge origin + the FIXED mint path, never from user input.
    let mintUrl: string;
    try {
      mintUrl = new URL("/forge/_gateway/session", forgeOrigin).href;
    } catch {
      throw DataLayerError.of("NetworkError", "Invalid forge origin", { recoverable: false });
    }

    let res: Response;
    try {
      res = await fetch(mintUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        credentials: "include",
        cache: "no-store",
      });
    } catch (err) {
      throw DataLayerError.of("NetworkError", "Couldn't reach the forge service", {
        recoverable: true,
        context: { cause: String(err) },
      });
    }
    if (res.status === 401) {
      throw DataLayerError.of("NotAuthenticated", "The forge service rejected the session");
    }
    if (!res.ok) {
      throw DataLayerError.of("NetworkError", `Forge service returned ${String(res.status)}`, {
        recoverable: true,
      });
    }
    const body: unknown = await res.json().catch(() => null);
    const expiresAt =
      typeof body === "object" && body !== null
        ? (body as { expiresAt?: unknown }).expiresAt
        : undefined;
    if (typeof expiresAt !== "number") {
      throw DataLayerError.of("NetworkError", "Forge service returned an incomplete session", {
        recoverable: true,
      });
    }
    return { expiresAt };
  }

  async boardSyncUrl(): Promise<string | null> {
    // `null` means "derive from the page": the same-origin /jam-sync path that
    // is also this layer's mint default. When something points the mint
    // elsewhere (a test, today), the socket follows it — the mint and the
    // socket are two halves of one relay and must never split.
    return this.jamSyncUrl === "/jam-sync" ? null : this.jamSyncUrl;
  }

  /**
   * The live SDK client for the ceremony adapter, or `null` when signed out.
   *
   * Deliberately NOT on the `MatrixDataLayer` contract. Ceremonies' Matrix
   * adapter (`createMatrixCeremonyStore`) speaks room state and per-user room
   * account data through the SDK directly — surfaces the cross-platform
   * contract does not model — and this narrow accessor keeps that traffic OFF
   * the contract until the desktop build needs ceremonies. At that point the
   * layer-mediated design (contract methods each platform implements)
   * replaces this accessor; until then, layers that lack the method simply
   * have no ceremonies, which is honest — Tauri has no SDK client to hand
   * out. The ceremony wiring discovers the method with a runtime probe
   * (`ceremonyClientOf`, in board/ceremonies/ceremony-client.ts), so nothing
   * outside this file names `WebDataLayer`.
   *
   * Returns the CURRENT client, never a captured one: a signed-out layer
   * answers `null`, and a re-login answers the new session's client.
   */
  ceremonyClient(): MatrixClient | null {
    return this.client;
  }

  async canEnableBoards(roomId: string, level: number, managerLevel?: number): Promise<boolean> {
    const { client, room } = this.requireRoom(roomId);
    const content = this.powerLevelsContent(room);
    const me = client.getUserId();
    const mine = (me === null ? undefined : content.users?.[me]) ?? content.users_default ?? 0;

    // TWO checks, per the room-version authorization rules. Sending the event
    // is necessary but not sufficient.
    const toSend =
      content.events?.[EventType.RoomPowerLevels] ?? content.state_default ?? STATE_DEFAULT_LEVEL;
    if (mine < toSend) return false;

    // Changing an `events` entry additionally requires that BOTH its current
    // and new values are within the sender's level. A room with the board event
    // at 100 refuses a PL50 caller lowering it to 0, even though that caller may
    // send m.room.power_levels — which is exactly the case a single check misses.
    for (const type of BOARD_EVENT_TYPES) {
      const current = content.events?.[type];
      if (current !== undefined && current > mine) return false;
    }
    // The ceremony overrides ship in the same enable write, under the same
    // rule — current AND new value of each entry within the sender's level —
    // so a yes here must cover them too, or the button succeeds its check and
    // the homeserver rejects the write.
    for (const [type, value] of Object.entries(this.ceremonyOverrides(managerLevel))) {
      const current = content.events?.[type];
      if (current !== undefined && current > mine) return false;
      if (value > mine) return false;
    }
    return level <= mine;
  }

  async getMembership(roomId: string, userId: string): Promise<string | null> {
    // requireRoom throws NotFound for an unknown room, keeping "unknown room"
    // and "no membership recorded" distinct answers — collapsed, the boards UI
    // would offer re-provisioning into a room that does not exist.
    const { client } = this.requireRoom(roomId);
    // Asked of the SERVER, not the local room state. Sessions sync with
    // lazy-loaded members, so `room.getMember` only sees members who appeared
    // in the timeline or as heroes — a service account that joined quietly is
    // absent from the cache while its membership event exists, and answering
    // null from that would offer a re-invite for a room already provisioned.
    // One state read, not a listMembers page: this backs a per-room yes/no
    // check about a single account.
    try {
      const content = (await client.getStateEvent(roomId, EventType.RoomMember, userId)) as {
        membership?: unknown;
      };
      return typeof content.membership === "string" ? content.membership : null;
    } catch (error) {
      // Only "no such member event" is the room answering "never joined".
      // Everything else — 403, 429, 5xx — is the question going unanswered, and
      // unanswered must not become "not a member".
      if (
        typeof error === "object" &&
        error !== null &&
        (error as { errcode?: unknown }).errcode === "M_NOT_FOUND"
      ) {
        return null;
      }
      throw error;
    }
  }

  private powerLevelsContent(room: Room): {
    events?: Record<string, number>;
    users?: Record<string, number>;
    users_default?: number;
    state_default?: number;
  } {
    const state = room.getLiveTimeline().getState(EventTimeline.FORWARDS);
    return (
      state?.getStateEvents(EventType.RoomPowerLevels, "")?.getContent<{
        events?: Record<string, number>;
        users?: Record<string, number>;
        users_default?: number;
        state_default?: number;
      }>() ?? {}
    );
  }

  async setPowerLevel(roomId: string, userId: string, level: number): Promise<void> {
    const { client } = this.requireRoom(roomId);
    // The homeserver authorizes (M_FORBIDDEN if our level is too low). The
    // resulting m.room.power_levels state change flows through the bridge as
    // room.updated → the member roles / panel refresh. Translate the SDK error
    // so a rejection surfaces as a clean message rather than a raw MatrixError.
    await this.auditedAction(
      "change this member's role",
      { action: "power_level_changed", target: { roomId, userId }, context: { level } },
      async () => {
        await client.setPowerLevel(roomId, userId, level);
      },
    );
    // Emitted here as well as by the SDK bridge: a consumer that fails closed
    // on a permission change should do so on the click, not a sync round-trip
    // later. Classified, so it is distinguishable from ordinary activity.
    this.emit({ type: "room.updated", roomId, changed: "permissions" });
  }
  async setInvitePowerLevel(roomId: string, level: number): Promise<void> {
    const { client, room } = this.requireRoom(roomId);
    const content = this.powerLevelsContent(room);
    await this.auditedAction(
      "change who can invite",
      { action: "invite_policy_changed", target: { roomId }, context: { level } },
      async () => {
        // Read-modify-write, like enableBoards. Sending only `{ invite }` would
        // drop `users`, `events`, `redact` and every other threshold — one
        // "who can invite" change would erase the room's whole moderation model.
        // The homeserver authorizes (M_FORBIDDEN when our level is too low, or
        // when the CURRENT invite level is above it); auditedAction translates
        // the rejection into a clean Forbidden.
        await client.sendStateEvent(
          roomId,
          EventType.RoomPowerLevels,
          { ...content, invite: level },
          "",
        );
      },
    );
    this.emit({ type: "room.updated", roomId, changed: "permissions" });
  }
  async inviteUser(roomId: string, userId: string): Promise<void> {
    const { client, room } = this.requireRoom(roomId);
    const trimmed = userId.trim();
    if (!trimmed) throw DataLayerError.of("InvalidInput", "A user id is required");
    const target = qualifyUserId(trimmed, domainOf(client.getUserId() ?? ""));
    await this.auditedAction(
      "invite this user",
      { action: "invite_member", target: { roomId, userId: target } },
      async () => {
        await client.invite(roomId, target);
      },
    );
    // Emit so the member list refreshes promptly (also arrives via sync).
    this.emit({ type: "room.updated", roomId: room.roomId });
  }
  async kickMember(roomId: string, userId: string, reason: string | null): Promise<void> {
    const { client } = this.requireRoom(roomId);
    await this.auditedAction(
      "remove this member",
      {
        action: "kick_member",
        target: { roomId, userId },
        ...(reason !== null ? { context: { reason } } : {}),
      },
      async () => {
        await client.kick(roomId, userId, reason ?? undefined);
      },
    );
  }
  async banMember(roomId: string, userId: string, reason: string | null): Promise<void> {
    const { client } = this.requireRoom(roomId);
    await this.auditedAction(
      "ban this member",
      {
        action: "ban_member",
        target: { roomId, userId },
        ...(reason !== null ? { context: { reason } } : {}),
      },
      async () => {
        await client.ban(roomId, userId, reason ?? undefined);
      },
    );
  }
  async unbanMember(roomId: string, userId: string): Promise<void> {
    const { client } = this.requireRoom(roomId);
    await this.auditedAction(
      "unban this member",
      { action: "unban_member", target: { roomId, userId } },
      async () => {
        await client.unban(roomId, userId);
      },
    );
  }
  async redactEvent(roomId: string, eventId: string, reason: string | null): Promise<void> {
    // Admin/moderator redaction of another user's message. The homeserver
    // authorizes via the room's redact power level; translate a rejection.
    const { client } = this.requireRoom(roomId);
    await this.auditedAction(
      "delete this message",
      {
        action: "redact_event",
        target: { roomId, eventId },
        ...(reason !== null ? { context: { reason } } : {}),
      },
      async () => {
        await client.redactEvent(
          roomId,
          eventId,
          undefined,
          reason !== null ? { reason } : undefined,
        );
      },
    );
  }

  /**
   * Append to this session's in-memory audit log and notify subscribers. A
   * no-op when signed out (no recorder). Recording must never break the audited
   * action, so failures are swallowed.
   */
  /**
   * Record one audit entry (best-effort; never surfaces as an action failure).
   * Long-running flows (the crypto actions) pass the `recorder` they CAPTURED
   * before their awaits, so an entry can't land in a successor session's log
   * after a mid-flow logout/re-login; a nulled/retired recorder is a no-op.
   */
  private async recordAudit(
    rec: AuditRecord,
    recorder: AuditRecorder | null = this.auditRecorder,
  ): Promise<void> {
    if (recorder === null) return;
    try {
      const entry = await recorder.record(rec);
      this.emit({ type: "audit.emitted", entry });
    } catch {
      // Audit must not surface as an action failure.
    }
  }

  /**
   * Run an auditable action, recording the outcome either way: `success` when it
   * resolves, `denied` for a Forbidden rejection (policy), `failed` otherwise
   * (system/network). `run`'s rejection is translated with `label` and rethrown,
   * so callers see the same error they did before; its resolved value is passed
   * through, so value-returning actions can flow through unchanged.
   *
   * A `run` that already throws a `DataLayerError` (e.g. it translated the SDK
   * error itself) is recorded and rethrown as-is, never re-translated — so its
   * `Forbidden` code still maps to `denied` and the caller sees the original
   * message. A client-side `InvalidInput` rejection (e.g. a blank name) is the
   * exception: the operation was never attempted server-side, so it's neither a
   * policy `denied` nor a system `failed` (see `AuditResult` in
   * packages/contracts/src/audit.ts) — it's rethrown without an audit entry. `successTarget`
   * lets an action whose target is only known once it succeeds (a create returns
   * the new id) attach that target to the success entry; failures predate the id,
   * so they're recorded without a target.
   */
  private async auditedAction<T>(
    label: string,
    rec: Omit<AuditRecord, "result">,
    run: () => Promise<T>,
    successTarget?: (value: T) => NonNullable<AuditRecord["target"]>,
  ): Promise<T> {
    // Capture the recorder BEFORE the await: a logout/re-login during `run()`
    // must attribute this entry to the session that initiated it, never to a
    // successor session's log (parity with the crypto/server-admin paths; A3).
    const recorder = this.auditRecorder;
    let value: T;
    try {
      value = await run();
    } catch (err) {
      const translated = DataLayerError.is(err) ? err : translateActionError(err, label);
      if (translated.code !== "InvalidInput") {
        await this.recordAudit(
          { ...rec, result: translated.code === "Forbidden" ? "denied" : "failed" },
          recorder,
        );
      }
      throw translated;
    }
    await this.recordAudit(
      { ...rec, result: "success", ...(successTarget ? { target: successTarget(value) } : {}) },
      recorder,
    );
    return value;
  }

  async getAuditLog(
    roomId: string | null,
    cursor: string | null,
    limit: number,
  ): Promise<Page<AuditEntryDTO>> {
    this.requireClient();
    if (this.session === null || this.auditRecorder === null) {
      throw DataLayerError.of("NotAuthenticated", "Not signed in");
    }
    requirePositiveLimit(limit);
    return this.auditRecorder.list(roomId, cursor, limit);
  }
  // ─── Server admin (Synapse Admin API; model A: the user's OWN token) ────

  async isServerAdmin(): Promise<boolean> {
    // A probe, never a throw: ask for the smallest possible page of the same
    // endpoint listUsers uses. 200 = the account holds server-admin; anything
    // else (403 non-admin, missing API, network trouble) reads as "no admin
    // surface" — the UI simply doesn't offer the section, and every real call
    // is still authorized server-side.
    const request = this.adminRequest();
    if (request === null) return false;
    try {
      await request(Method.Get, "/v2/users", { from: "0", limit: "1" });
      return true;
    } catch {
      return false;
    }
  }

  async listUsers(cursor: string | null, limit: number): Promise<Page<AdminUserDTO>> {
    requirePositiveLimit(limit);
    const request = this.adminRequest();
    if (request === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    let resp: SynapseUsersResponse;
    try {
      resp = (await request(Method.Get, "/v2/users", {
        from: cursor ?? "0",
        limit: String(limit),
        guests: "false",
        // Synapse EXCLUDES deactivated accounts by default; the console lists
        // them (with a badge) — an admin needs to see what's been deactivated.
        deactivated: "true",
      })) as SynapseUsersResponse;
    } catch (err) {
      throw translateAdminError(err, "list accounts");
    }
    const items = (resp.users ?? []).map(
      (u): AdminUserDTO => ({
        userId: u.name,
        displayName: u.displayname ?? null,
        isServerAdmin: u.admin === true,
        deactivated: u.deactivated === true,
      }),
    );
    const token = resp.next_token;
    return token !== undefined && token !== null ? { items, nextCursor: String(token) } : { items };
  }

  async deactivateUser(userId: string): Promise<void> {
    const session = this.session;
    const request = this.adminRequest();
    if (session === null || request === null) {
      throw DataLayerError.of("NotAuthenticated", "Not signed in");
    }
    if (userId === session.userId) {
      throw DataLayerError.of(
        "InvalidInput",
        "You can’t deactivate your own account from the admin console",
      );
    }
    const recorder = this.auditRecorder;
    try {
      // erase:false — deactivate, don't GDPR-erase; erasure is a separate,
      // heavier operation that deserves its own explicit surface if ever needed.
      await request(Method.Post, `/v1/deactivate/${encodeURIComponent(userId)}`, undefined, {
        erase: false,
      });
    } catch (err) {
      const translated = translateAdminError(err, "deactivate this account");
      await this.recordAudit(
        {
          action: "user_deactivated",
          target: { userId },
          result: translated.code === "Forbidden" ? "denied" : "failed",
        },
        recorder,
      );
      throw translated;
    }
    await this.recordAudit(
      { action: "user_deactivated", target: { userId }, result: "success" },
      recorder,
    );
  }

  async resetUserPassword(userId: string, newPassword: string): Promise<void> {
    const request = this.adminRequest();
    if (request === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    if (newPassword === "") {
      throw DataLayerError.of("InvalidInput", "A new password is required");
    }
    const recorder = this.auditRecorder;
    try {
      // logout_devices:true — a reset password should retire existing sessions.
      await request(Method.Post, `/v1/reset_password/${encodeURIComponent(userId)}`, undefined, {
        new_password: newPassword,
        logout_devices: true,
      });
    } catch (err) {
      const translated = translateAdminError(err, "reset this account’s password");
      // NEVER any password material in the audit entry — action + target only.
      await this.recordAudit(
        {
          action: "user_password_reset",
          target: { userId },
          result: translated.code === "Forbidden" ? "denied" : "failed",
        },
        recorder,
      );
      throw translated;
    }
    await this.recordAudit(
      { action: "user_password_reset", target: { userId }, result: "success" },
      recorder,
    );
  }

  async updateAdminUser(userId: string, patch: AdminUserUpdate): Promise<void> {
    const session = this.session;
    const request = this.adminRequest();
    if (session === null || request === null) {
      throw DataLayerError.of("NotAuthenticated", "Not signed in");
    }
    // Changing your OWN admin flag from the console is a self-lockout foot-gun
    // (revoke yourself and you can't undo it) — mirror deactivate's self-guard.
    // Clearing your own profile is harmless, so it's only the admin flag we guard.
    if (patch.admin !== undefined && userId === session.userId) {
      throw DataLayerError.of(
        "InvalidInput",
        "You can’t change your own server-admin status from the admin console",
      );
    }
    // The Synapse v2 user PUT (the same endpoint createUser upserts through), but
    // only the present fields — a profile field clears with "".
    const body: Record<string, unknown> = {};
    if (patch.admin !== undefined) body.admin = patch.admin;
    if (patch.displayName !== undefined) body.displayname = patch.displayName;
    if (patch.avatarUrl !== undefined) body.avatar_url = patch.avatarUrl;
    if (Object.keys(body).length === 0) {
      throw DataLayerError.of("InvalidInput", "Nothing to update");
    }
    const recorder = this.auditRecorder;
    // An admin-flag change is a privilege event; a profile clear is a separate,
    // lower-stakes one — audit them distinctly. A combined patch is a privilege
    // event first, so it takes the admin action.
    const action = patch.admin !== undefined ? "user_admin_changed" : "user_profile_cleared";
    // The action alone can't say grant-vs-revoke or name-vs-avatar, and a combined
    // patch would otherwise drop its profile half — so record what changed. No PII:
    // cleared fields log a boolean, never the (already-empty) value.
    const context = {
      ...(patch.admin !== undefined ? { admin: patch.admin } : {}),
      ...(patch.displayName !== undefined ? { clearedDisplayName: patch.displayName === "" } : {}),
      ...(patch.avatarUrl !== undefined ? { clearedAvatarUrl: patch.avatarUrl === "" } : {}),
    };
    try {
      await request(Method.Put, `/v2/users/${encodeURIComponent(userId)}`, undefined, body);
    } catch (err) {
      const translated = translateAdminError(err, "update this account");
      await this.recordAudit(
        {
          action,
          target: { userId },
          context,
          result: translated.code === "Forbidden" ? "denied" : "failed",
        },
        recorder,
      );
      throw translated;
    }
    await this.recordAudit({ action, target: { userId }, context, result: "success" }, recorder);
  }

  async createUser(
    localpart: string,
    password: string,
    displayName?: string,
  ): Promise<AdminUserDTO> {
    const session = this.session;
    const request = this.adminRequest();
    if (session === null || request === null) {
      throw DataLayerError.of("NotAuthenticated", "Not signed in");
    }
    const trimmed = localpart.trim();
    if (trimmed === "" || !/^[a-z0-9._=/-]+$/.test(trimmed)) {
      throw DataLayerError.of("InvalidInput", "That doesn’t look like a valid username");
    }
    if (password === "") {
      throw DataLayerError.of("InvalidInput", "A password is required");
    }
    const userId = `@${trimmed}:${domainOf(session.userId)}`;
    const recorder = this.auditRecorder;
    try {
      // PUT /v2/users is an UPSERT — a "create" surface must never silently
      // modify an existing account, so probe first. 404 = free to create; any
      // other GET failure (incl. 403 non-admin) classifies as usual.
      let exists = true;
      try {
        await request(Method.Get, `/v2/users/${encodeURIComponent(userId)}`);
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
        exists = false;
      }
      if (exists) {
        throw DataLayerError.of("InvalidInput", `${userId} already exists`);
      }
      await request(Method.Put, `/v2/users/${encodeURIComponent(userId)}`, undefined, {
        password,
        ...(displayName !== undefined && displayName !== "" ? { displayname: displayName } : {}),
        admin: false,
      });
    } catch (err) {
      if (DataLayerError.is(err) && err.code === "InvalidInput") throw err;
      const translated = DataLayerError.is(err)
        ? err
        : translateAdminError(err, "create this account");
      await this.recordAudit(
        {
          action: "user_created",
          target: { userId },
          result: translated.code === "Forbidden" ? "denied" : "failed",
        },
        recorder,
      );
      throw translated;
    }
    // No password material in the entry — action + target only.
    await this.recordAudit(
      { action: "user_created", target: { userId }, result: "success" },
      recorder,
    );
    return {
      userId,
      displayName: displayName ?? null,
      isServerAdmin: false,
      deactivated: false,
    };
  }

  async listAllRooms(cursor: string | null, limit: number): Promise<Page<AdminRoomDTO>> {
    requirePositiveLimit(limit);
    const request = this.adminRequest();
    if (request === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    let resp: SynapseRoomsResponse;
    try {
      resp = (await request(Method.Get, "/v1/rooms", {
        from: cursor ?? "0",
        limit: String(limit),
      })) as SynapseRoomsResponse;
    } catch (err) {
      throw translateAdminError(err, "list all rooms");
    }
    const items = (resp.rooms ?? []).map(
      (r): AdminRoomDTO => ({
        roomId: r.room_id,
        name: r.name ?? null,
        joinedMembers: r.joined_members ?? 0,
        encrypted: typeof r.encryption === "string" && r.encryption.length > 0,
        isPublic: r.public === true,
        isSpace: r.room_type === "m.space",
        creator: r.creator ?? null,
      }),
    );
    const token = resp.next_batch;
    return token !== undefined && token !== null ? { items, nextCursor: String(token) } : { items };
  }

  async destroyRoom(roomId: string): Promise<void> {
    const request = this.adminRequest();
    if (request === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const recorder = this.auditRecorder;
    try {
      // block:false — the id stays usable for a future room; purge:true — the
      // server drops the room's history. Members are removed either way.
      await request(Method.Delete, `/v1/rooms/${encodeURIComponent(roomId)}`, undefined, {
        block: false,
        purge: true,
      });
    } catch (err) {
      const translated = translateAdminError(err, "destroy this room");
      await this.recordAudit(
        {
          action: "room_destroyed",
          target: { roomId },
          result: translated.code === "Forbidden" ? "denied" : "failed",
        },
        recorder,
      );
      throw translated;
    }
    await this.recordAudit(
      { action: "room_destroyed", target: { roomId }, result: "success" },
      recorder,
    );
  }

  /**
   * The raw authed request into `/_synapse/admin`, or null when signed out (or
   * the client is a fake without the http surface — structural guard). Model A:
   * this rides the SAME access token as every other call; the homeserver
   * authorizes each request, so no extra authority ever enters the browser.
   */
  private adminRequest(): AdminRequestFn | null {
    const client = this.client;
    if (client === null || this.session === null) return null;
    const http = (
      client as {
        http?: { authedRequest?: (...args: never[]) => Promise<unknown> };
      }
    ).http;
    if (http === undefined || typeof http.authedRequest !== "function") return null;
    return (method, path, queryParams, body) =>
      (
        http as {
          authedRequest: (
            method: Method,
            path: string,
            queryParams: Record<string, string> | undefined,
            body: Record<string, unknown> | undefined,
            opts: { prefix: string },
          ) => Promise<unknown>;
        }
      ).authedRequest(method, path, queryParams, body, { prefix: "/_synapse/admin" });
  }

  async enablePush(): Promise<PushStatusDTO> {
    throw unsupported("enablePush");
  }
  async disablePush(): Promise<void> {
    throw unsupported("disablePush");
  }
  async pushStatus(): Promise<PushStatusDTO> {
    return { enabled: false, platform: "web" };
  }

  capabilities(): Capabilities {
    return DEFAULT_CAPABILITIES;
  }

  subscribe<T extends DataLayerEvent["type"]>(
    type: T,
    handler: (e: EventByType<T>) => void,
  ): Unsubscribe {
    return this.events.subscribe(type, handler);
  }

  private emit(event: DataLayerEvent): void {
    this.events.emit(event);
  }
}
