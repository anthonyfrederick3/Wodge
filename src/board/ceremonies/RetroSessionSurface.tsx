import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { BoardHost } from "@board-kit/boards";
import { findPhase, type CeremonyContext, type CeremonyRunner } from "@board-kit/ceremonies";
import { CeremonyPanel, useCeremony } from "@board-kit/ceremonies/ui";
import type {
  BoardEngine,
  BoardSummary,
  CapabilitySet,
  CommentStore,
  SurfaceProfile,
} from "@board-kit/contracts";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { invalidatesRoomState } from "@chat/contracts/events";
import { useRoom } from "../../hooks/rooms/useRoom";
import { retroTitleOf, type RetroStart } from "./retro";
import type { ActivitiesCeremonies } from "./wiring";

/**
 * A LIVE retro, filling the Activities pane: the full-screen `CeremonyPanel`
 * with the session's own board in its `board` slot (room-activities design
 * §2.5). Reached only from the hub — Live now's join, or the moment
 * `startRetro` resolves — never from an open jam or design board, which no
 * longer has any retro affordance.
 *
 * The surface has no back control of its own: a running retro is the meeting
 * (the Parabol shape), its exit is the End control, and the room header's
 * Activities toggle remains the escape for a participant who must look away.
 * When the session ENDS — through this panel's End or any other client's —
 * the surface reports `onClosed` and the hub shows the frozen entry instead.
 */
export interface RetroSessionSurfaceProps {
  readonly roomId: string;
  readonly layer: MatrixDataLayer;
  readonly ceremonies: ActivitiesCeremonies;
  /** The hub's engine: the session board is a live document like any other. */
  readonly engine: BoardEngine;
  readonly comments: CommentStore;
  readonly profile: SurfaceProfile;
  /** Whose surface this is — the author every ceremony call acts as. */
  readonly userId: string;
  /** Facilitation rights: gates the rail's controls and the End. */
  readonly canManage: boolean;
  /**
   * The HOST-resolved, unnarrowed grant. Resolved by the hub from power
   * levels — the catalogue cannot answer for a purpose-tagged board, by
   * design (§3.1) — and narrowed here per phase before the canvas mounts.
   */
  readonly capabilities: CapabilitySet;
  /**
   * The session's own board (`retro-<id>`), absent only on legacy records
   * that predate session-owned boards; the ceremony store then answers under
   * the bare room id, and no board slot is mounted.
   */
  readonly boardId?: string;
  /** The session's stamp when the opener knew it; titles degrade gracefully. */
  readonly startedAt?: number;
  /**
   * An in-panel start resolved — possible only in the transient gap where
   * this surface outlived its session. The hub re-points at what `startRetro`
   * answered, which per §2.2 is the winner's session whether or not it is
   * ours.
   */
  readonly onStarted: (start: RetroStart) => void;
  /** The mounted session is over; the hub takes the surface back. */
  readonly onClosed: () => void;
}

export function RetroSessionSurface({
  roomId,
  layer,
  ceremonies,
  engine,
  comments,
  profile,
  userId,
  canManage,
  capabilities,
  boardId,
  startedAt,
  onStarted,
  onClosed,
}: RetroSessionSurfaceProps): React.JSX.Element {
  const { bindings, flows } = ceremonies;
  // Legacy sessions (no owned board) are addressed by bare room id — the
  // store resolves the room either way (see MatrixCeremonyStore.roomOf).
  const storeBoardId = boardId ?? roomId;
  // Only for the classification banner: comments are ordinary messages in
  // this room and inherit its encryption, the board document does not.
  const room = useRoom(roomId);

  // Resolved FRESH per call, never captured — the runner and store are
  // stateless by design, so each call carries the authority the hub resolves
  // NOW: a demotion that blanks `capabilities` reaches the very next ceremony
  // call through this render's closure. Deliberately the UNNARROWED set:
  // `putDraft` requires `edit`, and the phase narrowing below takes the
  // canvas away, not the ceremony's own controls.
  const context = (): CeremonyContext => ({ author: userId, capabilities, canManage });

  const { state, loading, error, refresh } = useCeremony(bindings.store, storeBoardId, context);

  useEffect(() => {
    // Another client's advance or end can only reach the hook by re-reading:
    // the session is a room state event, and state changes arrive as
    // structural `room.updated` — the same signal every capability read
    // follows. (The store's own subscription also fires on real clients; the
    // layer signal is the one injected fakes can drive.)
    const off = layer.subscribe("room.updated", (event) => {
      if (event.roomId !== roomId) return;
      if (!invalidatesRoomState(event.changed)) return;
      refresh();
    });
    return off;
  }, [layer, roomId, refresh]);

  // Phase→tool narrowing (ceremonies spec §7), applied to the SESSION's board
  // only — it is the only board here. While the session sits in a
  // private-draft or vote phase nobody draws — reflection is private and
  // voting is reading — so `edit` comes off the set the canvas mounts with;
  // group, reveal and discuss leave the tools alone.
  const active = state !== null && state.endedAt === undefined;
  const phase = active ? (findPhase(state.definition, state.currentPhaseId)?.mode ?? null) : null;
  const phaseNarrows = phase === "private-draft" || phase === "vote";
  const boardCapabilities = useMemo(
    () => (phaseNarrows ? new Set([...capabilities].filter((c) => c !== "edit")) : capabilities),
    [capabilities, phaseNarrows],
  );

  // The exit is OBSERVED, not assumed: whoever ended the retro — this panel's
  // End, another facilitator, a repair — the frozen record reaches this hook
  // and the hub takes the surface back. Read through refs so the effect fires
  // on the state transition, not on every parent render.
  const onClosedRef = useRef(onClosed);
  const onStartedRef = useRef(onStarted);
  useLayoutEffect(() => {
    onClosedRef.current = onClosed;
    onStartedRef.current = onStarted;
  });
  const ended = state?.endedAt !== undefined;
  // Whether this surface ever SAW its session live. Load-bearing for the
  // cleared case below: a starter's own claim reaches the sync cache only on
  // the echo, so the first read can honestly answer null for a session that
  // exists — bouncing on that would kick every starter back to the hub.
  const sawLive = useRef(false);
  useEffect(() => {
    if (active) sawLive.current = true;
  }, [active]);
  // A session observed live that now answers NULL was CLEARED, not ended: a
  // shadow claim the winner's close swept (§2.2's amendment — no orphan
  // survives observation). There is no frozen record to observe an endedAt
  // on, so absence is the closure signal; an errored read stays mounted —
  // unknown is not gone.
  const cleared = sawLive.current && !loading && error === null && state === null;
  useEffect(() => {
    if (ended || cleared) onClosedRef.current();
  }, [ended, cleared]);

  // The panel's session controls, re-routed through the hub's flows:
  //
  // - `end` IS `closeRetro` — the full §2.4 sequence (freeze the canvas,
  //   freeze the record with the embedded summary, publish the card), never
  //   the bare `endSession` a plain runner would issue, which would leave an
  //   unfrozen canvas and a summary-less record.
  // - `start` goes through `startRetro`, reachable only in the transient
  //   ended/no-session gap before the hub reclaims the surface: a bare
  //   `runner.start` would mint a session ON this archived retro board.
  // - every mutation refreshes THIS hook, so the surface decision and the
  //   narrowing never trail the panel's own state (the OpenBoard lesson).
  const runner = useMemo<CeremonyRunner>(
    () => ({
      ...bindings.runner,
      start: async (_id, _def, ctx) => {
        const started = await flows.startRetro(roomId, ctx);
        onStartedRef.current(started);
        refresh();
        return started.session;
      },
      advance: async (id, toPhaseId, ctx) => {
        const advanced = await bindings.runner.advance(id, toPhaseId, ctx);
        refresh();
        return advanced;
      },
      end: async (_id, ctx) => {
        await flows.closeRetro(roomId, ctx);
        refresh();
      },
    }),
    [bindings.runner, flows, roomId, refresh],
  );

  // The board slot: a mount DESCRIPTOR derived from the session, not the
  // catalogue record — the catalogue refuses purpose-tagged boards (§3.1),
  // and the raw record may not have synced yet on the losing side of a start
  // race. BoardHost consumes only the id (engine binding) and the title
  // (labelling), both of which derive from the session (§2.1), so nothing
  // here can disagree with the record the winner provisioned.
  const sessionBoard: BoardSummary | null = useMemo(
    () =>
      boardId === undefined
        ? null
        : {
            boardId,
            scopeId: roomId,
            kind: "jam",
            lifecycle: "active",
            title: retroTitleOf(startedAt),
            // Unknown here — the session record says whose meeting it is, and
            // BoardHost never renders this field.
            createdBy: "",
            createdAt: startedAt ?? 0,
            updatedAt: startedAt ?? 0,
          },
    [boardId, roomId, startedAt],
  );

  const board =
    sessionBoard === null ? undefined : (
      <BoardHost
        board={sessionBoard}
        engine={engine}
        capabilities={boardCapabilities}
        comments={comments}
        // `undefined` while the room is unknown — the banner's neutral copy
        // exists for exactly that moment (see OpenBoard).
        {...(room.data === undefined
          ? {}
          : { discussionEncrypted: room.data.encryption.kind === "e2ee" })}
        profile={profile}
      />
    );

  return (
    <CeremonyPanel
      boardId={storeBoardId}
      store={bindings.store}
      runner={runner}
      ops={bindings.ops}
      definition={bindings.definition}
      context={context}
      {...(board === undefined ? {} : { board })}
    />
  );
}
