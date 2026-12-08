import { useEffect, useMemo, useRef, useState } from "react";
import { BoardList, createSnapshotPipeline, useBoards, useCreateBoard } from "@board-kit/boards";
import type { CeremonyContext } from "@board-kit/ceremonies";
import type {
  BoardEngine,
  BoardKind,
  BoardSummary,
  CapabilitySet,
  SurfaceProfile,
} from "@board-kit/contracts";
import { boardCapabilitiesFor } from "@chat/contracts/boards/capability";
import { invalidatesRoomState } from "@chat/contracts/events";
import type {
  WorkspaceDocContentDTO,
  WorkspaceDocDTO,
  WorkspaceDocKind,
} from "@chat/contracts/dtos/rooms";
import { Button } from "../components/primitives/Button";
import { DocumentIcon } from "../components/primitives/icons";
import { WorkspaceSurface } from "../components/workspace/WorkspaceSurface";
import { useWorkspaceDocsForRoom } from "../hooks/rooms/useWorkspaceDocs";
import { ensureDocumentsService } from "../lib/room-service";
import { DesignBoardThumbnail } from "./DesignBoardThumbnail";
import { MatrixBoardThumbnail } from "./MatrixBoardThumbnail";
import { OpenBoard } from "./OpenBoard";
import { FrozenRetroView } from "./ceremonies/FrozenRetroView";
import { RetroSessionSurface } from "./ceremonies/RetroSessionSurface";
import { retroTitleOf, type RetroSessionEntry, type RetroStart } from "./ceremonies/retro";
import { ceremonyClientOf } from "./ceremonies/ceremony-client";
import { createActivitiesCeremonies, type ActivitiesCeremonies } from "./ceremonies/wiring";
import { createChatDesignEngine } from "./design-engine";
import { createChatJamEngine } from "./jam-engine";
import { createMatrixBoardBindings, type BoardsHost } from "./matrix-boards";

/**
 * The room's ACTIVITIES surface — the hub of room-activities design §2.5.
 *
 * A native sectioned list: **Live now** (a running retro, first, one-click
 * join — rendered only while a session runs), **Boards** (the existing
 * catalogue, which already excludes purpose-tagged records), and **Retros**
 * (past sessions, newest first, materializing only once one exists — the
 * Teams-Wiki lesson: nothing renders empty). One `+ New ▾` covers creation;
 * sessions are verbs, so "Start retro" lives there rather than on any board.
 *
 * Everything host-specific is confined to `createMatrixBoardBindings`,
 * `MatrixBoardThumbnail` and the ceremonies wiring: board-kit renders the
 * catalogue and the ceremony panel without knowing what either talks to. The
 * engine is the REAL one — live documents over the relay — and the retro
 * surfaces ride the same engine, because a session's canvas is a jam board
 * like any other (§2.1).
 */

/**
 * What fills the pane instead of the hub list. Exactly one at a time: an
 * ordinary opened board, a LIVE retro session, or a frozen retro record.
 */
type ActivitySurface =
  | { readonly kind: "board"; readonly board: BoardSummary }
  | {
      readonly kind: "retro";
      readonly sessionId: string;
      /** The surface epoch this open minted — the concession's staleness gate. */
      readonly epoch: number;
      readonly boardId?: string;
      readonly startedAt?: number;
    }
  | { readonly kind: "record"; readonly entry: RetroSessionEntry }
  | { readonly kind: "workspace"; readonly doc: WorkspaceDocContentDTO };

/** Nothing, until the host has answered. */
const NO_CAPABILITIES: CapabilitySet = new Set();

const count = (n: number, noun: string): string => `${String(n)} ${noun}${n === 1 ? "" : "s"}`;

export interface ActivitiesPanelProps extends BoardsHost {
  readonly roomId: string;
  readonly profile?: SurfaceProfile;
  /** Whether the viewer may rename or archive — and facilitate retros. */
  readonly canManage?: boolean;
  /**
   * Injection seam for tests, which need an engine they can drive. The default
   * is the REAL one — live documents over the relay — and no production caller
   * passes this. This is the JAM engine; retros and jam boards use it.
   */
  readonly engine?: BoardEngine;
  /**
   * Injection seam for the DESIGN engine, mirroring `engine?`. The default is the
   * real Penpot-backed one; design boards use it, routed by `board.kind`.
   */
  readonly designEngine?: BoardEngine;
  /**
   * Injection seam mirroring `engine?`: a memory ceremony store and fake
   * flows instead of a MatrixClient. The default is the REAL wiring, built
   * from the layer's ceremony client when it has one; layers without the
   * accessor simply have no ceremony sections (see ceremonies/ceremony-client.ts).
   */
  readonly ceremonies?: ActivitiesCeremonies;
  /**
   * The room header's "Retro live — Join" was clicked: once the live session
   * is known, open its surface directly instead of stopping at the hub.
   * Consumed once per mount — the hub is still one Back away.
   */
  readonly joinLive?: boolean;
  /**
   * The room header's "Start retro" verb was chosen while the surface was
   * closed: once the create gate has answered, start (or join, on a lost
   * race) directly. Consumed once per mount, dropped in a room whose gate
   * says no — the hub then explains itself.
   */
  readonly startIntent?: boolean;
  /**
   * Leave the activities surface for the room's conversation. Rendered as the
   * hub's own back control, mirroring the board's "Back to activities" — every
   * level of the stack names its way out where the user is looking, rather
   * than asking them to un-press a header button.
   */
  readonly onBack?: () => void;
  /**
   * The CryptPad workspace origin (from `useAddon("workspace")`), passed ONLY for an
   * E2EE room (RoomView gates it) since a pad's session key must stay end-to-end
   * encrypted. Undefined ⇒ the workspace tier is off here and shows no trace, exactly
   * like a disabled board tier.
   */
  readonly workspaceOrigin?: string;
  readonly workspaceServiceUserId?: string;
}

export function ActivitiesPanel({
  roomId,
  profile = "web",
  canManage = false,
  engine: injectedEngine,
  designEngine: injectedDesignEngine,
  ceremonies: injectedCeremonies,
  joinLive = false,
  startIntent = false,
  onBack,
  workspaceOrigin,
  workspaceServiceUserId,
  ...host
}: ActivitiesPanelProps): React.JSX.Element {
  const {
    layer,
    userId,
    uploadMedia,
    capabilityConfig,
    boardServiceUserId,
    designServiceUserId,
    warn,
  } = host;
  // Registry semantics (see src/lib/addons.ts): a board tier is enabled iff its
  // service is wired. No wiring ⇒ the tier is off ⇒ its create affordance and
  // catalogue entries are not offered here — "off hides the whole surface".
  const boardsEnabled = boardServiceUserId !== undefined;
  const designEnabled = designServiceUserId !== undefined;
  // Same registry semantics: the workspace tier is on iff its origin is wired (and the
  // room is E2EE, which RoomView enforces before passing it). Off ⇒ no create item, no
  // section — off hides the whole surface.
  const workspaceEnabled = workspaceOrigin !== undefined;
  // Depends on the config's VALUES, not the object's identity. A caller passing
  // an inline literal — the natural thing to write — would otherwise hand this
  // a new object every render, rebuilding the catalogue each time. `useBoards`
  // keys its state on catalogue identity, so it would never own its own result
  // and the list would sit in "loading" forever.
  const managerPowerLevel = capabilityConfig?.managerPowerLevel;
  const editPowerLevel = capabilityConfig?.editPowerLevel;
  const bindings = useMemo(
    () =>
      createMatrixBoardBindings({
        layer,
        userId,
        uploadMedia,
        // Threaded EXPLICITLY: this component destructures its host props, so a
        // field added to BoardsHost that is not named here is silently dropped —
        // which is precisely how the service id reached the panel and went no
        // further, leaving enabling boards inviting nobody.
        ...(boardServiceUserId === undefined ? {} : { boardServiceUserId }),
        // Threaded the same way, and for the same reason: a BoardsHost field
        // not named here is silently dropped by the destructure, which is how a
        // configured service id reaches the panel and goes no further.
        ...(designServiceUserId === undefined ? {} : { designServiceUserId }),
        ...(warn === undefined ? {} : { warn }),
        ...(managerPowerLevel === undefined || editPowerLevel === undefined
          ? {}
          : { capabilityConfig: { managerPowerLevel, editPowerLevel } }),
      }),
    [
      layer,
      userId,
      uploadMedia,
      managerPowerLevel,
      editPowerLevel,
      boardServiceUserId,
      designServiceUserId,
      warn,
    ],
  );

  /**
   * The surface being viewed, if any.
   *
   * Tagged with its room so an open board — or a joined retro — cannot survive
   * into a room it does not belong to. Nothing about an OPENING is tracked
   * here: closing renders the hub instead, which unmounts the surface and
   * destroys its grant — that unmount is what stops a reopened board reviving
   * stale authority, so grant state must stay inside `OpenBoard` rather than
   * moving up here.
   */
  const [rawSurface, setSurface] = useState<{
    roomId: string;
    surface: ActivitySurface;
  } | null>(null);
  const current = rawSurface?.roomId === roomId ? rawSurface.surface : null;

  // Per room, and remade when the room changes: a comment store is scoped to
  // one room's timeline.
  const comments = useMemo(() => bindings.comments(roomId), [bindings, roomId]);
  // TWO engines for the panel's lifetime, one per board kind; each opened board
  // gets its own live document through the matching one. Stable across renders so
  // an open board is not remounted by a new engine identity. Depend on the layer
  // alone — the origins are the deployment's same-origin defaults.
  const jamEngine = useMemo(
    () => injectedEngine ?? createChatJamEngine({ layer, userId }),
    [injectedEngine, layer, userId],
  );
  const designEngine = useMemo(
    () => injectedDesignEngine ?? createChatDesignEngine({ layer }),
    [injectedDesignEngine, layer],
  );
  // A pipeline per engine — a design board's thumbnails come from the design
  // engine, a jam board's from jam — selected by the opened board's kind.
  const jamPipeline = useMemo(
    () =>
      createSnapshotPipeline({
        engine: jamEngine,
        catalog: bindings.thumbnails,
        upload: bindings.upload,
      }),
    [jamEngine, bindings],
  );
  const designPipeline = useMemo(
    () =>
      createSnapshotPipeline({
        engine: designEngine,
        catalog: bindings.thumbnails,
        upload: bindings.upload,
      }),
    [designEngine, bindings],
  );
  const engineFor = (kind: BoardKind): BoardEngine =>
    kind === "design" ? designEngine : jamEngine;
  const pipelineFor = (kind: BoardKind): ReturnType<typeof createSnapshotPipeline> =>
    kind === "design" ? designPipeline : jamPipeline;

  // Ceremonies ride the web layer's SDK client. Other layers lack the
  // accessor, the probe answers null, and the retro sections are simply
  // absent — which is honest, not degraded (see ceremonies/ceremony-client.ts).
  //
  // Probed ONCE per layer, not per render: the ceremony store's identity
  // derives from the client's, and an accessor answering a fresh object each
  // call would rebuild the store every render — under which `useCeremony`
  // can never settle, because the state it holds is tagged with a store no
  // current render owns. The panel mounts signed-in (RoomView gates on the
  // session), so the one probe cannot race the login.
  const ceremonyClient = useMemo(() => ceremonyClientOf(layer), [layer]);
  // The configured service accounts, kept out of the ceremony roster and its
  // "N participants" count — a relay or gateway is a member so a service can
  // read state, never a participant. Built from the two ids the host provides
  // (the same pair `serviceAccountIds(config)` gathers) rather than re-reading
  // config here, so ceremonies see exactly what the rest of this panel does.
  const serviceAccounts = useMemo(
    () =>
      new Set(
        [boardServiceUserId, designServiceUserId, workspaceServiceUserId].filter(
          (id): id is string => id !== undefined,
        ),
      ),
    [boardServiceUserId, designServiceUserId, workspaceServiceUserId],
  );
  const ceremonies = useMemo(
    () =>
      injectedCeremonies ??
      (ceremonyClient === null
        ? null
        : createActivitiesCeremonies({
            client: ceremonyClient,
            layer,
            serviceAccountIds: serviceAccounts,
          })),
    [injectedCeremonies, ceremonyClient, layer, serviceAccounts],
  );

  /**
   * The viewer's board grant, from POWER LEVELS — the same mapping the
   * catalogue applies (`boardCapabilitiesFor`), read directly because the
   * catalogue refuses to answer for purpose-tagged boards by design (§3.1)
   * and the retro surfaces are exactly those boards. Same discipline as
   * OpenBoard's read: only the latest read applies, and a permission change
   * fails CLOSED before the re-read lands.
   */
  const [rawCapabilities, setCapabilities] = useState<{
    roomId: string;
    caps: CapabilitySet;
  } | null>(null);
  const capabilities = rawCapabilities?.roomId === roomId ? rawCapabilities.caps : NO_CAPABILITIES;
  useEffect(() => {
    // Without ceremonies nothing here consumes the grant — OpenBoard reads
    // its own — so no read is issued at all.
    if (ceremonies === null) return undefined;
    let issued = 0;
    const read = (): void => {
      issued += 1;
      const mine = issued;
      layer
        .getPowerLevels(roomId)
        .then((pl) => {
          if (mine !== issued) return;
          const config =
            managerPowerLevel === undefined || editPowerLevel === undefined
              ? undefined
              : { managerPowerLevel, editPowerLevel };
          setCapabilities({ roomId, caps: boardCapabilitiesFor(pl.ownLevel, config) });
        })
        .catch(() => {
          // An unreadable grant is not an open one.
          if (mine !== issued) return;
          setCapabilities({ roomId, caps: NO_CAPABILITIES });
        });
    };
    read();
    const off = layer.subscribe("room.updated", (event) => {
      if (event.roomId !== roomId) return;
      if (!invalidatesRoomState(event.changed)) return;
      if (event.changed === "permissions") {
        // FAIL CLOSED. A demotion is exactly the case where holding the old
        // grant until a slow read returns leaves editing live in the meantime.
        setCapabilities({ roomId, caps: NO_CAPABILITIES });
      }
      read();
    });
    return () => {
      issued += 1;
      off();
    };
  }, [ceremonies, layer, roomId, managerPowerLevel, editPowerLevel]);

  // Resolved FRESH per call, never captured, exactly as the ceremony ports
  // demand: each call carries the authority this render resolved.
  const ceremonyContext = (): CeremonyContext => ({ author: userId, capabilities, canManage });

  /**
   * The room's retro sessions, live and frozen — the source of the Live now
   * and Retros sections. Derived from SESSIONS, never from boards, so the
   * canvas appears exactly once (§3.1). Re-read on structural `room.updated`
   * (how a session state event arrives) and on the hub's own nonce, bumped
   * when a flow this client ran has certainly changed the answer.
   */
  const [rawSessions, setSessions] = useState<{
    roomId: string;
    entries: readonly RetroSessionEntry[];
    /** The surface epoch this listing was READ under — see `surfaceEpoch`. */
    epoch: number;
  } | null>(null);
  const sessions = rawSessions?.roomId === roomId ? rawSessions.entries : null;
  const [sessionsNonce, setSessionsNonce] = useState(0);
  /**
   * A monotonic stamp bumped by every retro-surface open. Listings carry the
   * epoch they were READ under, so the concession below can tell a listing
   * that POSTDATES the mounted surface from a pre-start snapshot: a session
   * that ended just before this user started the next one would otherwise
   * still sit "live" in the held snapshot, and the concession would read it
   * as an elected rival and re-open a finished meeting.
   */
  const surfaceEpoch = useRef(0);
  /**
   * The latest listing, readable from openSession's post-await
   * continuations — a closure only sees the render it was created in, and a
   * ref mirrored at COMMIT time would lag them: a continuation and the
   * setSessions that should inform it drain from the same microtask queue,
   * with React's commit somewhere behind both. So the ref is written at
   * RESOLVE time, in the listing's own then-handler, guarded so an
   * out-of-order older resolve can never regress it.
   */
  const sessionsRef = useRef<{
    roomId: string;
    entries: readonly RetroSessionEntry[];
    epoch: number;
  } | null>(null);
  /**
   * Only the LATEST issued listing read may apply — to the ref AND the
   * state. Two structural updates can race two reads inside one surface
   * epoch, and an older result resolving last would overwrite the newer
   * truth in both places (the same discipline as OpenBoard's capability
   * read). Later issues also carry equal-or-higher epochs, so this
   * subsumes the per-epoch guard.
   */
  const listingSeq = useRef(0);
  const flows = ceremonies === null ? null : ceremonies.flows;
  const canView = capabilities.has("view");
  useEffect(() => {
    // Listing requires `view`; before the grant has loaded the refusal is
    // certain, so the read waits for it rather than burning a rejection.
    if (flows === null || !canView) return undefined;
    let cancelled = false;
    const read = (): void => {
      // Captured at CALL time, not at resolve: a read initiated before an
      // open resolves with pre-open truth however late it lands.
      const epoch = surfaceEpoch.current;
      listingSeq.current += 1;
      const seq = listingSeq.current;
      flows
        .listRetroSessions(roomId, { author: userId, capabilities, canManage })
        .then((entries) => {
          if (seq !== listingSeq.current) return;
          const snapshot = { roomId, entries, epoch };
          // Resolve-time truth for post-await revalidation, written here
          // rather than mirrored at commit — the mount continuation and the
          // state update drain from one microtask queue, with React's
          // commit behind both. Kept even when this effect instance was
          // superseded; the data is no less real.
          sessionsRef.current = snapshot;
          if (!cancelled) setSessions(snapshot);
        })
        .catch(() => {
          // A refused or failed listing leaves the sections absent rather
          // than rendering a claim the read could not back.
        });
    };
    read();
    const off = layer.subscribe("room.updated", (event) => {
      if (event.roomId !== roomId) return;
      if (!invalidatesRoomState(event.changed)) return;
      read();
    });
    return () => {
      cancelled = true;
      off();
    };
    // `capabilities` identity re-reads on grant changes; `sessionsNonce` is
    // the manual nudge from flows this client just ran.
  }, [flows, layer, roomId, userId, capabilities, canView, canManage, sessionsNonce]);
  const refreshSessions = (): void => {
    setSessionsNonce((n) => n + 1);
  };

  const liveEntry = sessions?.find((s) => s.live) ?? null;
  const pastEntries = useMemo(() => (sessions ?? []).filter((s) => !s.live), [sessions]);

  /**
   * The ONE door for every navigation that is not a session open: it bumps
   * the surface epoch, so a retro open still awaiting its repair is
   * SUPERSEDED by whatever the user chose next — a board, a frozen record,
   * the hub itself — instead of landing on top of it when the repair
   * settles. `openSession` mints its own token through the same counter.
   */
  const mintEpoch = (): number => {
    surfaceEpoch.current += 1;
    return surfaceEpoch.current;
  };
  const showSurface = (surface: ActivitySurface | null): void => {
    mintEpoch();
    setSurface(surface === null ? null : { roomId, surface });
  };

  const openSession = async (
    sessionId: string,
    boardId: string | undefined,
    startedAt: number | undefined,
    // The navigation token defaults to "this call IS the navigation"; a
    // caller whose user acted EARLIER — startRetro, whose click precedes a
    // whole claim/provision flow — passes the token that click minted, so
    // everything read or chosen since then outranks this mount.
    token: number = mintEpoch(),
  ): Promise<void> => {
    // §2.3's recovery, wired where OBSERVATION happens: any authorized
    // client opening a live session completes its missing projections — the
    // board record a crashed winner never provisioned, the start card that
    // never posted. AWAITED before the mount, because the missing board
    // record is exactly what the engine's ticket mint is about to ask the
    // relay for, and a mount refused mid-repair is terminal for that
    // surface. Idempotent by derivation, so the common case is two no-op
    // reads; best-effort by design, so a joiner without rights (or a
    // session that ended between the listing and the click) repairs nothing
    // — the refusal is the repair's, never the join's.
    // The token is MINTED at (or before) entry and the mount checks it
    // after every await: a listing read while the repair runs must count as
    // postdating this open — sync can reveal the elected rival in exactly
    // that window, and a snapshot stamped older than the mount would let
    // the concession reject the winner it already knows about. The same
    // token supersedes an older open whose repair settles after a newer
    // one's — navigations land in click order or not at all.
    if (ceremonies !== null) {
      try {
        await ceremonies.flows.repairRetroProjections(roomId, sessionId, ceremonyContext());
      } catch {
        // Best-effort by contract; the join proceeds regardless.
      }
    }
    if (token !== surfaceEpoch.current) return;
    // Revalidated against the LATEST eligible listing before committing: a
    // post-token snapshot can already name a different elected winner, and
    // a claim known to be defeated must never become interactive — even
    // transiently, its End would act on the room's authoritative session.
    // The re-point re-enters through this same door with the SAME token:
    // the winner inherits the click.
    const known = sessionsRef.current;
    if (known !== null && known.roomId === roomId && known.epoch >= token) {
      const elected = known.entries.find((s) => s.live);
      if (elected !== undefined && elected.sessionId !== sessionId) {
        await openSession(elected.sessionId, elected.boardId, elected.startedAt, token);
        return;
      }
    }
    setSurface({
      roomId,
      surface: {
        kind: "retro",
        sessionId,
        epoch: token,
        ...(boardId === undefined ? {} : { boardId }),
        ...(startedAt === undefined ? {} : { startedAt }),
      },
    });
  };

  /**
   * §2.2's convergence at the reader, applied to a MOUNTED surface: two
   * mutually blind starters can each pass their local election and open
   * their own claim. When sync reveals both, every reader elects the same
   * winner and the listing suppresses the shadow — but the mounted surface
   * reads its own BOARD-scoped store view, which would keep the shadow
   * looking live, and its End acts on the room's ELECTED session: closing
   * the winner while looking at the loser. The losing claimant concedes
   * here instead, re-pointed into the winner's meeting. Nothing moves on a
   * listing that merely LAGS — the epoch gate rejects any snapshot read
   * before this surface opened, and only an affirmatively different elected
   * live session in a POST-open listing is a defeat to concede.
   */
  useEffect(() => {
    if (current?.kind !== "retro" || rawSessions?.roomId !== roomId) return;
    if (rawSessions.epoch < current.epoch) return;
    const elected = rawSessions.entries.find((s) => s.live);
    if (elected === undefined || elected.sessionId === current.sessionId) return;
    // The loser is RETIRED before the winner's repair is awaited: left
    // mounted through a slow repair, its End would still close the room's
    // ELECTED session, and every structural update in the window would
    // start another repair because `current` still named the loser. The
    // hub stands in for the transition — its Live now row already names
    // the winner — and the awaited open replaces it when the repair
    // settles; a fresher click in between supersedes it by epoch.
    showSurface(null);
    void openSession(elected.sessionId, elected.boardId, elected.startedAt);
    // openSession is a per-render closure over stable setters; the guards
    // above make re-runs converge.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, rawSessions, roomId]);

  /**
   * The header's join request: consumed once per mount, once the listing has
   * answered. The panel remounts each time the Activities surface opens, so
   * "once" is per opening — and if the retro ended in between, the hub simply
   * shows, which is the honest answer to a stale invitation.
   */
  const joinedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!joinLive || sessions === null || joinedFor.current === roomId) return;
    joinedFor.current = roomId;
    const live = sessions.find((s) => s.live);
    if (live !== undefined) void openSession(live.sessionId, live.boardId, live.startedAt);
    // openSession is a per-render closure over stable setters; the ref guard
    // makes this effect one-shot per room regardless.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joinLive, sessions, roomId]);

  // ---- The + New menu: the hub's ONE creation entry (§2.5). ----------------

  // `useBoards` here answers only `canCreate` (and setup refresh); the list
  // itself is BoardList's own instance. Both are cache-backed reads of the
  // same catalogue, so the duplication costs a map walk, not a request.
  const hub = useBoards(bindings.catalog, roomId);
  const { create, creating, error: createError } = useCreateBoard(bindings.catalog, roomId);
  // Workspace pads for this room, only when the tier is on (null disables the query).
  const workspaceDocs = useWorkspaceDocsForRoom(
    workspaceEnabled ? roomId : null,
    workspaceServiceUserId,
  );
  const [rawWorkspaceError, setWorkspaceError] = useState<{
    roomId: string;
    message: string;
  } | null>(null);
  const workspaceError = rawWorkspaceError?.roomId === roomId ? rawWorkspaceError.message : null;
  // Tagged with the room, like every in-progress interaction: the panel can be
  // re-pointed at another room without remounting, and a draft or an open
  // menu must not follow it there.
  const [rawMenu, setMenu] = useState<{ roomId: string; open: boolean } | null>(null);
  const menuOpen = rawMenu?.roomId === roomId && rawMenu.open;
  const [rawNaming, setNaming] = useState<{
    roomId: string;
    title: string;
    kind: BoardKind;
  } | null>(null);
  const naming = rawNaming?.roomId === roomId ? rawNaming : null;
  const [rawStartError, setStartError] = useState<{ roomId: string; error: Error } | null>(null);
  const startError = rawStartError?.roomId === roomId ? rawStartError.error : null;
  // The room whose first design board could NOT get the design gateway invited
  // (the creator lacked the power, or the homeserver was unreachable). Tagged
  // by room, like every in-progress interaction, so the degraded banner cannot
  // follow a re-pointed panel into a room whose invite actually landed. A design
  // board is graded by the gateway reading the room's state as its service
  // account, so an uninvited gateway means the board may never open — hence a
  // banner with a retry rather than a silent swallow.
  const [rawDesignServiceError, setDesignServiceError] = useState<{ roomId: string } | null>(null);
  const designServiceError = rawDesignServiceError?.roomId === roomId;
  const [rawDesignRetry, setDesignRetry] = useState<{ roomId: string } | null>(null);
  const designRetrying = rawDesignRetry?.roomId === roomId;
  const [rawStarting, setStarting] = useState<{ roomId: string } | null>(null);
  const starting = rawStarting?.roomId === roomId;

  // Gated on the CATALOGUE's create gate as well as manage rights: starting a
  // retro mints a session-owned board, so it requires exactly what creating a
  // board requires — including the room's opt-in, whose provisioning is also
  // what installs the ceremony power-level overrides (the PL0 ballot entry).
  // Offered in an unprovisioned room, a manager's start would SUCCEED and
  // leave every participant's vote refused at the homeserver.
  const canStartRetro = ceremonies !== null && canManage && hub.canCreate;
  // Whether the "+ New" menu has anything to offer: a board of an enabled tier the
  // user may create in this room, or a retro. Gates both the header and the menu so
  // a deployment with every board tier off never shows an empty create control.
  const anyCreatable =
    ((boardsEnabled || designEnabled) && hub.canCreate) || canStartRetro || workspaceEnabled;

  /**
   * Make the design gateway's service account a member of `targetRoomId`, so it
   * can grade the design boards created there. Idempotent: an already
   * invited/joined account is treated as done (`isMember`), which is BOTH the
   * "first design board" gate — a prior design board already invited it — and
   * the already-in-room tolerance. Resolves to whether the account is now (or
   * was already) present, so a caller clears its degraded banner only on
   * success. Best-effort by necessity — the board is already written — but the
   * caller surfaces a failure rather than swallowing it.
   */
  const ensureDesignService = async (targetRoomId: string): Promise<boolean> => {
    const service = bindings.designService;
    // No design tier deployed: nothing to invite, nothing degraded.
    if (service === undefined) return true;
    try {
      if (await service.isMember(targetRoomId)) return true;
      await service.invite(targetRoomId);
      return true;
    } catch {
      // Forbidden (this creator can't invite) or an unreachable homeserver: the
      // board exists but the gateway can't see it. The banner offers the retry.
      return false;
    }
  };

  const retryDesignService = async (): Promise<void> => {
    if (designRetrying) return;
    const started = { roomId };
    setDesignRetry(started);
    const ok = await ensureDesignService(roomId);
    setDesignRetry((prev) => (prev === started ? null : prev));
    if (ok) setDesignServiceError(null);
  };

  const submitCreate = async (): Promise<void> => {
    // One in-flight creation at a time; a board with no visible name cannot
    // be told apart in the grid, so an empty title is refused in place.
    if (naming === null || creating) return;
    const title = naming.title.trim();
    if (title === "") return;
    const submitted = rawNaming;
    // The kind the user chose in the + New menu, carried through naming — a
    // design board persists kind: "design", a jam board kind: "jam". The room
    // is captured too, so the invite below acts on the room the user submitted
    // in even if the panel is re-pointed while the create is in flight.
    const { kind, roomId: submittedRoomId } = naming;
    const created = await create(kind, title);
    // Only the draft that was submitted closes — by identity, since every
    // keystroke mints a new object. A failed create leaves its error in the
    // alert; the closed form is not a claim of success, the re-listing is.
    setNaming((prev) => (prev === submitted ? null : prev));
    // A design board is graded by the design gateway reading THIS room's state
    // as its service account, so the first one created here must invite that
    // account or the board will not open. Gated on a SUCCESSFUL design create
    // (`create` resolves null on failure) and NEVER fired for jam boards; the
    // ensure is idempotent, so only the first design board actually invites.
    if (created !== null && kind === "design") {
      const ok = await ensureDesignService(submittedRoomId);
      setDesignServiceError(ok ? null : { roomId: submittedRoomId });
    }
  };

  const createWorkspaceDoc = async (kind: WorkspaceDocKind): Promise<void> => {
    if (!workspaceEnabled) return;
    const submittedRoomId = roomId;
    try {
      await ensureDocumentsService(layer, submittedRoomId, workspaceServiceUserId);
      // The document opens with no session key: CryptPad generates one on first
      // edit and `setWorkspaceSessionKey` registers it (see WorkspaceSurface).
      const created = await layer.createWorkspaceDoc(kind, "Untitled document", "");
      // Born in a room means shared into it — the owner need not be a member of
      // anywhere for this, but a document created here should be visible here.
      await layer.grantWorkspaceAccess(
        created.docId,
        { kind: "room", value: submittedRoomId },
        "edit",
      );
      const opened = await layer.openWorkspaceDoc(created.docId);
      setWorkspaceError((prev) => (prev?.roomId === submittedRoomId ? null : prev));
      showSurface({ kind: "workspace", doc: opened });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setWorkspaceError({ roomId: submittedRoomId, message });
      warn?.(`workspace document create failed: ${message}`);
    }
  };

  const startRetro = async (): Promise<void> => {
    if (ceremonies === null || starting) return;
    // The CLICK is the navigation, so the click mints the token: the whole
    // claim/provision flow runs under it, a listing that syncs the true
    // winner mid-flow postdates it, and a board or record chosen while the
    // start runs outranks the eventual mount.
    const token = mintEpoch();
    const started = { roomId };
    setStarting(started);
    setStartError(null);
    let outcome: RetroStart;
    try {
      // §2.2 end to end, inside the flow: generate → claim → provision → card.
      // A `started: false` answer means someone else's claim won (or a retro
      // was already running) — the flow has already JOINED the winner's
      // session, and this surface opens it exactly as Live now's join would.
      outcome = await ceremonies.flows.startRetro(roomId, ceremonyContext());
    } catch (cause) {
      setStarting((prev) => (prev === started ? null : prev));
      setStartError({
        roomId,
        error: cause instanceof Error ? cause : new Error(String(cause)),
      });
      return;
    }
    setStarting((prev) => (prev === started ? null : prev));
    refreshSessions();
    // The winner's stamp is not in the answer; "now" is exact for a start we
    // won and merely vague for one we joined — the title degrades to "Retro".
    await openSession(
      outcome.session.sessionId,
      outcome.boardId,
      outcome.started ? Date.now() : undefined,
      token,
    );
  };

  /**
   * The room header's Start retro verb (§2.5: "sessions are verbs" — the
   * verb exists at the header level while the hub is closed, riding the Room
   * actions menu rather than a second standing button). Consumed once per
   * mount, once the create gate has answered: a room that turns out to be
   * unprovisioned simply shows the hub, setup notice and all — which is the
   * honest answer to a verb the room cannot yet run.
   */
  const startedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!startIntent || hub.loading || startedFor.current === roomId) return;
    startedFor.current = roomId;
    if (canStartRetro) void startRetro();
    // startRetro is a per-render closure over stable setters; the ref guard
    // makes this effect one-shot per room.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startIntent, hub.loading, canStartRetro, roomId]);

  // ---- Surfaces ------------------------------------------------------------

  if (current?.kind === "board") {
    return (
      <OpenBoard
        key={current.board.boardId}
        board={current.board}
        roomId={roomId}
        catalog={bindings.catalog}
        layer={layer}
        pipeline={pipelineFor(current.board.kind)}
        engine={engineFor(current.board.kind)}
        comments={comments}
        profile={profile}
        onClose={() => {
          showSurface(null);
        }}
      />
    );
  }
  if (current?.kind === "retro" && ceremonies !== null) {
    return (
      <RetroSessionSurface
        // Remount per session: participant-scoped panel state must not
        // survive into another meeting.
        key={current.sessionId}
        roomId={roomId}
        layer={layer}
        ceremonies={ceremonies}
        engine={jamEngine}
        comments={comments}
        profile={profile}
        userId={userId}
        canManage={canManage}
        capabilities={capabilities}
        {...(current.boardId === undefined ? {} : { boardId: current.boardId })}
        {...(current.startedAt === undefined ? {} : { startedAt: current.startedAt })}
        onStarted={(start: RetroStart) => {
          refreshSessions();
          void openSession(start.session.sessionId, start.boardId, undefined);
        }}
        onClosed={() => {
          // The meeting is over: the hub takes the surface back and re-reads,
          // so the frozen entry is showing when the facilitator lands.
          showSurface(null);
          refreshSessions();
        }}
      />
    );
  }
  if (current?.kind === "record") {
    return (
      <FrozenRetroView
        key={current.entry.sessionId}
        roomId={roomId}
        entry={current.entry}
        engine={jamEngine}
        comments={comments}
        profile={profile}
        onBack={() => {
          showSurface(null);
        }}
      />
    );
  }

  if (current?.kind === "workspace" && workspaceOrigin !== undefined) {
    return (
      <WorkspaceSurface
        key={current.doc.docId}
        doc={current.doc}
        workspaceOrigin={workspaceOrigin}
        onClose={() => {
          showSurface(null);
        }}
      />
    );
  }

  // ---- The hub -------------------------------------------------------------

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {(onBack !== undefined || anyCreatable) && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2">
          {onBack !== undefined && (
            <Button variant="secondary" size="sm" onClick={onBack}>
              ← Back to chat
            </Button>
          )}
          <span className="min-w-0 flex-1" aria-hidden="true" />
          {/* + New appears only when at least one thing is creatable: a board of an
              ENABLED tier the user may create here, or a retro. With every board
              tier off (and no retro), the menu would be empty, so it is withheld. */}
          {anyCreatable && (
            <div className="activities-new">
              <Button
                size="sm"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => {
                  setMenu({ roomId, open: !menuOpen });
                  setNaming(null);
                }}
              >
                {/* The glyph signals the menu; the accessible name stays "+ New". */}+ New{" "}
                <span aria-hidden="true">▾</span>
              </Button>
              {menuOpen && (
                <div role="menu" className="activities-menu">
                  {boardsEnabled && (
                    <button
                      type="button"
                      role="menuitem"
                      className="activities-menu-item"
                      onClick={() => {
                        // The kind is decided here and carried through naming to
                        // create(kind, title) — the NAME is next.
                        setMenu({ roomId, open: false });
                        setNaming({ roomId, title: "", kind: "jam" });
                      }}
                    >
                      New jam board
                    </button>
                  )}
                  {designEnabled && (
                    <button
                      type="button"
                      role="menuitem"
                      className="activities-menu-item"
                      onClick={() => {
                        setMenu({ roomId, open: false });
                        setNaming({ roomId, title: "", kind: "design" });
                      }}
                    >
                      New design board
                    </button>
                  )}
                  {canStartRetro && (
                    <button
                      type="button"
                      role="menuitem"
                      className="activities-menu-item"
                      // Offered even while a retro runs: §2.2 makes the call
                      // safe — the store refuses a second session and the
                      // flow joins the running one instead.
                      disabled={starting}
                      onClick={() => {
                        setMenu({ roomId, open: false });
                        void startRetro();
                      }}
                    >
                      {starting ? "Starting…" : "Start retro"}
                    </button>
                  )}
                  {workspaceEnabled && (
                    <button
                      type="button"
                      role="menuitem"
                      className="activities-menu-item"
                      onClick={() => {
                        setMenu({ roomId, open: false });
                        void createWorkspaceDoc("doc");
                      }}
                    >
                      New document
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {startError && (
        <p
          role="alert"
          className="mx-4 mt-2 rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger"
        >
          Couldn’t start the retro. {startError.message}
        </p>
      )}
      {createError && (
        <p
          role="alert"
          className="mx-4 mt-2 rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger"
        >
          Couldn’t create the board. {createError.message}
        </p>
      )}
      {workspaceError !== null && (
        <p
          role="alert"
          className="mx-4 mt-2 rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger"
        >
          Couldn’t create the document. {workspaceError}
        </p>
      )}
      {designServiceError && (
        // The board was created, but the design gateway could not be added, so
        // it may never open. Actionable, not a silent log: the same alert shape
        // as above, plus a Retry that re-attempts the invite in place.
        <div
          role="alert"
          className="mx-4 mt-2 flex items-center gap-2 rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger"
        >
          <span className="min-w-0 flex-1">
            The design service couldn’t be added to this room — design boards may not open until
            it’s invited.
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={designRetrying}
            onClick={() => {
              void retryDesignService();
            }}
          >
            {designRetrying ? "Retrying…" : "Retry"}
          </Button>
        </div>
      )}
      {naming !== null && (
        <form
          className="activities-naming"
          onSubmit={(event) => {
            event.preventDefault();
            void submitCreate();
          }}
        >
          <input
            className="activities-input"
            aria-label="Board title"
            placeholder="Name this board"
            value={naming.title}
            onChange={(event) => {
              // Preserve the chosen kind while the title is edited.
              setNaming({ roomId, title: event.target.value, kind: naming.kind });
            }}
          />
          <Button type="submit" size="sm" disabled={creating}>
            {creating ? "Creating…" : "Create"}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              setNaming(null);
            }}
          >
            Cancel
          </Button>
        </form>
      )}
      <div className="activities-hub">
        {liveEntry !== null && (
          <section aria-label="Live now" className="activities-section">
            <h3 className="activities-heading">Live now</h3>
            <button
              type="button"
              className="activities-row activities-row--live"
              onClick={() => {
                void openSession(liveEntry.sessionId, liveEntry.boardId, liveEntry.startedAt);
              }}
            >
              <span className="activities-live-dot" aria-hidden="true" />
              <span className="activities-title">{retroTitleOf(liveEntry.startedAt)}</span>
              <span className="activities-meta">
                {count(liveEntry.participants.length, "participant")}
              </span>
              <span className="activities-join">Join</span>
            </button>
          </section>
        )}
        {/* With EVERY board tier off, the Boards section leaves no trace — no
            catalogue, empty state, or "Enable boards" setup (off hides the surface).
            The catalogue itself already filters out any board of a disabled kind. */}
        {(boardsEnabled || designEnabled) && (
          <div className="activities-section">
            <h3 className="activities-heading">Boards</h3>
            <BoardList
              // Opening a board unmounts this list, so returning to it remounts
              // and re-reads the catalogue — which is what surfaces a thumbnail
              // captured while the board was open. The key covers the room
              // change.
              key={roomId}
              catalog={bindings.catalog}
              scopeId={roomId}
              canManage={canManage}
              renderThumbnail={(board) =>
                // Jam/Excalidraw boards capture a real preview; design/Penpot boards
                // can't, so they get their own labelled tile instead of reusing the
                // empty "no preview" placeholder (which means "capture one").
                board.kind === "design" ? (
                  <DesignBoardThumbnail board={board} />
                ) : (
                  <MatrixBoardThumbnail board={board} />
                )
              }
              onOpen={(board) => {
                showSurface({ kind: "board", board });
              }}
              // Enabling boards flips this hub's `canCreate` too, so the + New
              // menu appears the moment the setup action lands rather than on
              // the next remount.
              onSetupRun={hub.refresh}
            />
          </div>
        )}
        {workspaceEnabled && workspaceDocs.data !== undefined && workspaceDocs.data.length > 0 && (
          <section aria-label="Workspace" className="activities-section">
            <h3 className="activities-heading">Workspace</h3>
            <ul className="activities-list">
              {workspaceDocs.data.map((entry: WorkspaceDocDTO) => (
                <li key={entry.docId}>
                  <button
                    type="button"
                    className="activities-row"
                    onClick={() => {
                      // Opening authorises fresh at the gateway, so the capability
                      // the surface renders is this caller's, resolved right now.
                      void (async () => {
                        try {
                          const opened = await layer.openWorkspaceDoc(entry.docId);
                          showSurface({ kind: "workspace", doc: opened });
                        } catch (err) {
                          setWorkspaceError({
                            roomId,
                            message: err instanceof Error ? err.message : String(err),
                          });
                        }
                      })();
                    }}
                  >
                    <DocumentIcon aria-hidden className="shrink-0 text-fg-muted" />
                    <span className="activities-title">{entry.title || "Untitled document"}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {pastEntries.length > 0 && (
          <section aria-label="Retros" className="activities-section">
            <h3 className="activities-heading">Retros</h3>
            <ul className="activities-list">
              {pastEntries.map((entry) => (
                <li key={entry.sessionId}>
                  <button
                    type="button"
                    className="activities-row"
                    onClick={() => {
                      showSurface({ kind: "record", entry });
                    }}
                  >
                    <span className="activities-title">{retroTitleOf(entry.startedAt)}</span>
                    <span className="activities-meta">
                      {count(entry.participants.length, "participant")}
                      {/* The action count is the summary's answer; a record
                          frozen without one (a plain endSession) makes no
                          claim rather than claiming zero. */}
                      {entry.summary !== undefined &&
                        ` · ${count(entry.summary.actionItems.length, "action item")}`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
