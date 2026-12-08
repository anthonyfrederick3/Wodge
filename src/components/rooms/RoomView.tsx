import { Fragment, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { canManageBoards } from "@chat/contracts/boards/capability";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { useRetroLive } from "../../board/ceremonies/useRetroLive";
import { ceremonyClientOf } from "../../board/ceremonies/ceremony-client";
import { Composer } from "../messages/Composer";
import { MessageBubble } from "../messages/MessageBubble";
import { ConnectionBanner } from "./ConnectionBanner";
import { RoomInfoPanel } from "./RoomInfoPanel";
import { RoomMessageSearch } from "./RoomMessageSearch";
import { TypingIndicator } from "./TypingIndicator";
import { ActionMenu, ActionMenuItem } from "../primitives/ActionMenu";
import { AsyncStates } from "../primitives/AsyncStates";
import { Button } from "../primitives/Button";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { BoardIcon, LockIcon, SearchIcon } from "../primitives/icons";
import { useDataLayer } from "../../data/data-layer-context";
import { useAddon } from "../../lib/use-addons";
import { useRuntimeConfig } from "../../lib/config-context";
import { useServiceAccounts, excludeServiceAccounts } from "./useServiceAccounts";
import { useSurfaceProfile } from "../../hooks/useSurfaceProfile";
import { useMyUserId } from "../../hooks/auth/useSession";
import { useRoom } from "../../hooks/rooms/useRoom";
import { usePowerLevels, useMembers } from "../../hooks/rooms/useMembers";
import { useLeaveRoom } from "../../hooks/rooms/useMembership";
import { useMarkRead } from "../../hooks/timeline/useMarkRead";
import { TIMELINE_PAGE_SIZE, useTimeline } from "../../hooks/timeline/useTimeline";
import { useTimelineScroll } from "../../hooks/timeline/useTimelineScroll";
import { useUnreadMarker } from "../../hooks/timeline/useUnreadMarker";
import { formatDayDivider, sameDay } from "../../lib/relative-time";

/**
 * The hub, fetched when somebody opens it — not before.
 *
 * A dynamic import for the same reason `loadExcalidrawSurface` is one: the hub
 * drags the ceremony store, the retro flows, the jam engine and board-kit's
 * boards and ceremonies packages behind it, and none of that can be reached
 * without the Activities button. Statically imported it was ~16 kB gzip of the
 * startup payload that every visitor fetched before signing in — see the
 * budget in `scripts/startup-bundle.mjs`, which fails CI when this slips.
 *
 * No error boundary of its own: a chunk that will not load is caught by
 * `BootErrorBoundary` around the app, which offers a reload — the only real
 * remedy for a fetch that failed.
 */
const ActivitiesPanel = lazy(async () => ({
  default: (await import("../../board/ActivitiesPanel")).ActivitiesPanel,
}));

/**
 * Shown while that chunk is in flight. Deliberately a bare polite line, the
 * shape `BootShell` uses: the pane it replaces is already blank, so anything
 * heavier would be a spinner announcing a fetch that is usually over within a
 * frame.
 */
function ActivitiesLoading() {
  return (
    <p className="px-4 py-3 text-sm text-fg-muted" aria-live="polite">
      Loading activities…
    </p>
  );
}

interface RoomViewProps {
  roomId: string;
  onBack: () => void;
  /**
   * An event in this room to scroll to once the timeline has loaded it — set
   * when arriving from a cross-room (global) search hit. Cleared via `onJumped`
   * after the scroll so it fires once.
   */
  jumpToEventId?: string;
  onJumped?: () => void;
}

/**
 * The room's peer surfaces. Activities — the hub over boards and retro
 * sessions — is not an overlay: it takes the main pane, replacing the
 * timeline and composer. Entered through the HEADER button rather than a tab
 * row — a whole bar for two mutually exclusive surfaces read as chrome, and
 * testing said so. Room info is the exception to the replacement: it
 * describes the ROOM, so it sits beside whichever surface is showing instead
 * of forcing activities closed to appear.
 */
type RoomTab = "chat" | "activities";

/**
 * Consecutive messages from the same sender within this window render as a group
 * (no repeated sender/time header) to declutter rapid back-and-forth.
 */
const GROUP_WINDOW_MS = 5 * 60 * 1000;

/** Whether `event` continues a run from the same sender as `prev`. */
function isContinuation(prev: EventDTO | undefined, event: EventDTO): boolean {
  if (prev === undefined) return false;
  // A system notice (membership change) renders as a centered line, not a sender bubble, so it can't
  // start OR continue a run: the message after it must show its own avatar + name. Without this the
  // first message in a room groups under the room-creation "X joined" notice (same senderId) and
  // renders headerless — just a timestamp.
  if (prev.content.kind === "membership" || event.content.kind === "membership") return false;
  return (
    prev.senderId === event.senderId && event.ts >= prev.ts && event.ts - prev.ts <= GROUP_WINDOW_MS
  );
}

/** Whether `event` opens a new local calendar day relative to `prev` (a date divider). */
function startsNewDay(prev: EventDTO | undefined, event: EventDTO): boolean {
  if (!Number.isFinite(event.ts) || event.ts <= 0) return false;
  if (prev === undefined) return true; // first loaded message → label its day
  if (!Number.isFinite(prev.ts) || prev.ts <= 0) return true;
  return !sameDay(prev.ts, event.ts);
}

/** Whether the timeline has already shown this event (by id, or by txnId for echoes). */
function isSeen(seen: Set<string>, e: EventDTO): boolean {
  return seen.has(e.id) || (e.txnId !== undefined && seen.has(`txn:${e.txnId}`));
}

/** Mark an event (and its echo txnId) as shown. */
function markSeen(seen: Set<string>, e: EventDTO): void {
  seen.add(e.id);
  if (e.txnId !== undefined) seen.add(`txn:${e.txnId}`);
}

/**
 * Detail view for a single room: header (back button + room name + member
 * count), the timeline, and the composer.
 *
 * Owns the edit session: clicking "Edit" on an own message sets `editing`,
 * which switches the composer to edit mode; the composer clears it on save or
 * cancel.
 */
export function RoomView({ roomId, onBack, jumpToEventId, onJumped }: RoomViewProps) {
  const room = useRoom(roomId);
  // Growing scrollback window. Reset to one page whenever the room changes.
  const [limit, setLimit] = useState(TIMELINE_PAGE_SIZE);
  useEffect(() => {
    setLimit(TIMELINE_PAGE_SIZE);
  }, [roomId]);
  const timeline = useTimeline(roomId, limit);
  const ownUserId = useMyUserId();
  // Drives the moderator/admin "delete anyone's message" affordance: the viewer
  // may redact others when their level meets the room's redact threshold
  // (defaults to 50). No rights until loaded, so the surface only appears once
  // confirmed.
  const powerLevels = usePowerLevels(roomId).data;
  const canRedactOthers = powerLevels !== undefined && powerLevels.ownLevel >= powerLevels.redact;
  const dataLayer = useDataLayer();
  // Which toolset fits the screen. Deliberately NOT an authority input — the
  // board's capabilities are read from power levels inside `BoardsPanel`.
  const profile = useSurfaceProfile();
  // Stable identity: `BoardsPanel` rebuilds its Matrix bindings whenever this
  // changes, and a fresh closure each render would rebuild them every render.
  const uploadMedia = useCallback((blob: Blob) => dataLayer.uploadMedia(blob), [dataLayer]);
  // Which tiers are on + their service wiring come from the add-on registry — the
  // single way any surface learns a tier's state. The board POWER-LEVEL POLICY is
  // separate: it applies to jam AND design boards (and room provisioning), so it is
  // read straight from config.boards and holds even when the jam tier is off — a
  // design-only deployment keeps its configured thresholds instead of silently
  // dropping to the permissive defaults.
  const runtimeConfig = useRuntimeConfig();
  const boards = useAddon("boards");
  const design = useAddon("design");
  const workspace = useAddon("workspace");
  const boardPolicy = runtimeConfig.boards;
  // The configured service-account MXIDs (jam-sync, design gateway), excluded
  // from the timeline below the same way they are from People/rosters.
  const serviceAccounts = useServiceAccounts();
  // The header member count subtracts service accounts (the homeserver counts
  // them, but they are not people). Only when the FULL roster is loaded — its
  // length equals the raw count — so a paginated/large room can't undercount; it
  // falls back to the raw count there.
  const members = useMembers(roomId);
  const humanMemberCount =
    room.data && members.isSuccess && members.data.length === room.data.memberCount
      ? excludeServiceAccounts(members.data, serviceAccounts).length
      : (room.data?.memberCount ?? 0);
  // Renaming and archiving act on the board RECORD, not its document, so they
  // are governed by the manager level rather than by `edit`.
  const canManageBoardRecords =
    powerLevels !== undefined && canManageBoards(powerLevels.ownLevel, boardPolicy);
  // The message currently being edited (composer switches to edit mode).
  const [editing, setEditing] = useState<{ eventId: string; initialText: string } | null>(null);
  // Whether the room-info / member-list panel is open.
  const [infoOpen, setInfoOpen] = useState(false);
  // Message search is a sibling overlay to room-info; opening one closes the
  // other (they'd otherwise both want the right-hand panel slot on desktop).
  const [searchOpen, setSearchOpen] = useState(false);
  // Two-step leave: the header swaps to a confirm once "Leave" is clicked.
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  // Which surface fills the main pane, reset by `resetSignal` below.
  //
  // Derived during render rather than in an effect: an effect would paint one
  // frame of the previous room's board — or of a board while the caller is
  // waiting to scroll the timeline — before correcting itself.
  // `JSON.stringify` of the pair rather than a delimiter join: both parts are
  // free-form strings, and any separator either may contain lets two different
  // pairs collide — which here means failing to reset the tab.
  const resetSignal = JSON.stringify([roomId, jumpToEventId ?? ""]);
  // `join` marks that the tab was entered through the header's
  // "Retro live — Join"; `start` that it was entered through the Room
  // actions menu's "Start retro". The panel then opens the live session —
  // or starts one — directly instead of stopping at the hub. Reset with the
  // tab: a stale verb must not fire in another room.
  const [tabState, setTabState] = useState({
    signal: resetSignal,
    tab: "chat" as RoomTab,
    join: false,
    start: false,
  });
  let tab = tabState.tab;
  if (tabState.signal !== resetSignal) {
    // A room change is a context switch, and a requested jump needs the
    // timeline mounted — it can never resolve while activities fill the pane,
    // and the caller's `onJumped` would never fire to clear the request.
    tab = "chat";
    setTabState({ signal: resetSignal, tab: "chat", join: false, start: false });
  }
  // One predicate for both the surface swap and the composer, so they can never
  // disagree — a signed-out user left on the activities tab would otherwise get
  // the timeline with no composer.
  const showActivities = tab === "activities" && ownUserId !== null;
  const joinLive = tabState.signal === resetSignal && tabState.join;
  const startIntent = tabState.signal === resetSignal && tabState.start;
  const selectTab = (next: RoomTab) => {
    // Message search lives INSIDE the chat surface, so choosing activities
    // unmounts it — its flag is left alone so the panel a user had open is
    // still there when they come back. Room info persists across the switch
    // by design: it describes the room, not the surface.
    setTabState({ signal: resetSignal, tab: next, join: false, start: false });
  };
  // Whether a retro session is running in this room — the live signal that
  // escapes the hub (room-activities design §2.5). Cheap: a sync-cache read,
  // re-taken only on structural room updates (see useRetroLive).
  const retroLive = useRetroLive(roomId);
  // The verb renders only where ceremonies can RUN: on a layer without the
  // client accessor (Tauri, signed-out) the hub resolves no bindings and a
  // clicked Start would consume the intent and do nothing — a dead menu item
  // pretending otherwise.
  const ceremoniesAvailable = ceremonyClientOf(dataLayer) !== null;
  const leave = useLeaveRoom();
  // Stable events array: React Query returns a stable reference, and the memo keeps
  // the `?? []` fallback from minting a fresh identity every render while undefined.
  // Service accounts (jam-sync, the design gateway) are presented as services, not
  // participants — their invite/join/leave events are dropped from the timeline
  // just as they are from People and rosters, so the room doesn't narrate service
  // plumbing ("admin invited …", "… joined the room"). Filtering here, before the
  // virtualizer and continuation, keeps grouping correct. (Other Matrix clients
  // may still show these — removing that needs homeserver-level integration.)
  const events = useMemo(
    () =>
      (timeline.data?.events ?? []).filter(
        (e) => !(e.content.kind === "membership" && serviceAccounts.has(e.content.userId)),
      ),
    [timeline.data, serviceAccounts],
  );
  const hasOlder = timeline.data?.prevCursor != null;

  // The timeline is VIRTUALIZED — only rows near the viewport are in the DOM. Row 0 is
  // the "Load older" affordance (when more history exists), then one row per event.
  const eventOffset = hasOlder ? 1 : 0;
  const rowCount = eventOffset + events.length;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const getItemKey = useCallback(
    (index: number): string | number => {
      if (hasOlder && index === 0) return "load-older";
      return events[index - eventOffset]?.id ?? index;
    },
    [hasOlder, events, eventOffset],
  );
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => containerRef.current,
    // Rough first estimate; each row self-measures via measureElement, so variable
    // heights (grouped vs headed messages, media, dividers) settle after render.
    estimateSize: () => 84,
    overscan: 8,
    getItemKey,
  });
  const scrollToBottom = useCallback(() => {
    if (rowCount > 0) virtualizer.scrollToIndex(rowCount - 1, { align: "end" });
  }, [virtualizer, rowCount]);
  // Bring a specific event into view (search + catch-up jumps). Off-screen rows aren't
  // in the DOM under virtualization, so scroll by INDEX — not getElementById.
  const scrollToEvent = useCallback(
    (eventId: string, align: "center" | "start" = "center") => {
      const ei = events.findIndex((e) => e.id === eventId);
      if (ei < 0) return;
      virtualizer.scrollToIndex(ei + eventOffset, { align });
    },
    [events, eventOffset, virtualizer],
  );
  const { recordAnchor, atBottom } = useTimelineScroll(
    roomId,
    events,
    containerRef,
    scrollToBottom,
  );

  // ── New-tail-arrival tracking (enter pop + "New messages" pill) ──────────
  // Rows mount/unmount under the virtualizer, so "mounted" ≠ "new". Track
  // every event id (and echo txnId, so a local: → canonical id swap doesn't
  // re-pop) the timeline has already shown; a row enters with animate-msg-in
  // only when its id appears at the TAIL after the first successful load.
  // Load-older prepends sit BELOW the previous window length and are marked
  // seen wholesale — history never pops.
  const seenIdsRef = useRef<Set<string>>(new Set());
  const readyRef = useRef(false); // this room's first page has loaded
  const prevCountRef = useRef(0); // events.length at the last commit
  // Tail arrivals while scrolled up — drives the floating "↓ New messages" pill.
  const [unseenTailCount, setUnseenTailCount] = useState(0);
  // Live mirror so the marking effect can count only arrivals the user isn't
  // already following (at-bottom arrivals are followed into view — no pill).
  const atBottomRef = useRef(true);
  // The row a jump (global search / in-room search / catch-up) landed on:
  // keeps a left accent bar + a ~2s background flash. Persists until the next
  // jump or a room switch (onJumped fires right after the scroll is scheduled,
  // so the styling can't hang off the cleared prop).
  const [jumpTargetId, setJumpTargetId] = useState<string | null>(null);
  useEffect(() => {
    seenIdsRef.current = new Set();
    readyRef.current = false;
    prevCountRef.current = 0;
    atBottomRef.current = true;
    setUnseenTailCount(0);
    setJumpTargetId(null);
  }, [roomId]);
  useEffect(() => {
    if (timeline.data === undefined) return; // wait for the first successful load
    const seen = seenIdsRef.current;
    if (readyRef.current) {
      // Count genuinely-new tail arrivals BEFORE marking seen (load-older
      // prepends shift old events up, so fresh prepended ids sit below the
      // previous window length and are not counted).
      let fresh = 0;
      for (let i = prevCountRef.current; i < events.length; i++) {
        const e = events[i];
        if (e !== undefined && !isSeen(seen, e)) fresh++;
      }
      if (fresh > 0 && !atBottomRef.current) {
        setUnseenTailCount((c) => c + fresh);
      }
    }
    readyRef.current = true;
    for (const e of events) markSeen(seen, e);
    prevCountRef.current = events.length;
  }, [events, timeline.data]);
  // Reaching the bottom (scroll listener flips atBottom) retires the pill.
  useEffect(() => {
    atBottomRef.current = atBottom;
    if (atBottom) setUnseenTailCount(0);
  }, [atBottom]);
  // Read at RENDER time (the marking effect above runs after): true only for
  // an id first appearing at the tail after the initial load. Stable identity
  // via useCallback — it reads only refs.
  const animateEnterFor = useCallback(
    (index: number, e: EventDTO): boolean =>
      readyRef.current && index >= prevCountRef.current && !isSeen(seenIdsRef.current, e),
    [],
  );
  // Arriving from a global-search hit: once this room's timeline has loaded the
  // target event, scroll it into view, then signal the parent to clear the
  // request so it fires exactly once. (Global search is scoped to loaded
  // timelines, so the event is in the window the room mounts with.)
  useEffect(() => {
    if (jumpToEventId === undefined) return;
    // Depend on the stable query result, not the `?? []` array literal (which
    // would be a new reference every render).
    const loaded = timeline.data?.events ?? [];
    if (!loaded.some((e) => e.id === jumpToEventId)) return;
    requestAnimationFrame(() => {
      scrollToEvent(jumpToEventId);
    });
    setJumpTargetId(jumpToEventId);
    onJumped?.();
  }, [jumpToEventId, timeline.data, onJumped, scrollToEvent]);
  // "Catch up on what you missed": a jump-to-first-unread affordance, baselined
  // at the read marker frozen on room entry.
  const unread = useUnreadMarker(roomId, events, atBottom);
  function jumpToUnread() {
    if (unread.firstUnreadId === null) return;
    scrollToEvent(unread.firstUnreadId, "start");
    setJumpTargetId(unread.firstUnreadId);
    unread.dismiss();
  }

  // Mark the room read up to its newest delivered message — but only while the
  // user is near the bottom (following the latest) AND the tab is visible. If
  // they've scrolled up to read history, don't advance the read marker past what
  // they've actually seen (so unreads accumulate for the catch-up affordance);
  // scrolling back down or refocusing the tab re-fires. Skip local echoes (no
  // server event id yet); the next live update carries the real id.
  const { mutate: markRead } = useMarkRead();
  const latestEventId = timeline.data?.events.at(-1)?.id;
  useEffect(() => {
    if (latestEventId === undefined || latestEventId.startsWith("local:")) return;
    // Activities replace the timeline, so `atBottom` goes stale rather than
    // false when its scroll container unmounts. Without this the room would
    // keep marking itself read while the user is looking at a board.
    if (tab !== "chat") return;
    if (!atBottom) return;
    const markIfVisible = (): void => {
      if (document.visibilityState === "visible") markRead({ roomId, eventId: latestEventId });
    };
    markIfVisible();
    document.addEventListener("visibilitychange", markIfVisible);
    return () => {
      document.removeEventListener("visibilitychange", markIfVisible);
    };
  }, [roomId, latestEventId, atBottom, markRead, tab]);

  // Stable identity so the memoised MessageBubble isn't re-rendered by a fresh
  // onEdit reference each render (setEditing is stable, so [] deps are safe).
  const startEdit = useCallback((event: EventDTO) => {
    if (event.content.kind === "text") {
      setEditing({ eventId: event.id, initialText: event.content.plain });
    }
  }, []);

  function jumpToEvent(eventId: string) {
    setSearchOpen(false);
    setJumpTargetId(eventId);
    // Let the overlay close, then bring the message into view (by index — see
    // scrollToEvent; the target may be off-screen and thus not in the DOM).
    requestAnimationFrame(() => {
      scrollToEvent(eventId);
    });
  }

  return (
    <section
      aria-labelledby="room-view-heading"
      // `relative` anchors the mobile full-screen Room-info overlay (absolute
      // inset-0) to this section.
      className="relative flex h-full min-h-0 flex-col bg-surface"
    >
      <header className="flex items-center gap-2 border-b border-border px-2 py-3 sm:gap-3 sm:px-4">
        <Button
          variant="secondary"
          size="sm"
          onClick={onBack}
          aria-label="Back to room list"
          className="md:hidden"
        >
          ← <span className="hidden sm:inline">Back</span>
        </Button>
        <MediaAvatar name={room.data?.name ?? "…"} mxc={room.data?.avatarMxc} size="sm" />
        <div className="min-w-0 flex-1">
          <h2
            id="room-view-heading"
            className="truncate text-base font-semibold"
            aria-live="polite"
          >
            {room.data?.encryption.kind === "e2ee" && (
              <LockIcon
                role="img"
                aria-hidden={false}
                aria-label="End-to-end encrypted"
                className="mr-1 inline align-[-0.125em] text-fg-muted"
              />
            )}
            {room.data?.name ?? "Loading…"}
          </h2>
          {room.data && (
            <p className="truncate text-xs text-fg-muted">
              {humanMemberCount} {humanMemberCount === 1 ? "member" : "members"}
              {room.data.encryption.kind === "e2ee" && " · End-to-end encrypted"}
            </p>
          )}
        </div>
        {!confirmingLeave && ownUserId !== null && retroLive && !showActivities && (
          <Button
            size="sm"
            // The live signal escaping the hub (room-activities design §2.5):
            // while the Activities surface is closed, the running retro is
            // one click away from the header. Primary, because it announces a
            // meeting in progress, not another view to browse.
            onClick={() => {
              setTabState({ signal: resetSignal, tab: "activities", join: true, start: false });
            }}
          >
            Retro live — Join
          </Button>
        )}
        {!confirmingLeave && ownUserId !== null && (
          <Button
            variant="secondary"
            size="sm"
            // The accessible name lives HERE, so it survives the responsive
            // text: on a narrow header the word yields to the glyph and the
            // room name keeps its width, but the control still answers to
            // "Activities" for every user and every test. The hub behind it
            // is also where "Start retro" lives (§2.5: sessions are verbs) —
            // a second standing header verb would crowd a bar that testing
            // already pared down to one toggle.
            aria-label="Activities"
            aria-pressed={showActivities}
            onClick={() => {
              selectTab(showActivities ? "chat" : "activities");
            }}
          >
            <BoardIcon />
            <span className="ml-1 hidden sm:inline">Activities</span>
          </Button>
        )}
        {!confirmingLeave && tab === "chat" && (
          <Button
            variant="secondary"
            size="sm"
            aria-label="Search messages"
            aria-pressed={searchOpen}
            onClick={() => {
              setSearchOpen((v) => !v);
              setInfoOpen(false);
            }}
          >
            <SearchIcon />
          </Button>
        )}
        {confirmingLeave ? (
          <span className="flex items-center gap-1">
            <Button
              variant="danger"
              size="sm"
              disabled={leave.isPending}
              onClick={() => {
                leave.mutate({ roomId }, { onSuccess: onBack });
              }}
            >
              {leave.isPending ? "Leaving…" : "Confirm leave"}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={leave.isPending}
              onClick={() => {
                setConfirmingLeave(false);
              }}
            >
              Cancel
            </Button>
          </span>
        ) : (
          <ActionMenu
            label="Room actions"
            triggerClassName="flex h-8 shrink-0 items-center rounded-md border border-border px-2 text-fg-muted hover:bg-surface-muted"
          >
            <ActionMenuItem
              onSelect={() => {
                // The info panel sits BESIDE whichever surface is showing —
                // opening it must never cost the user their open board, which
                // is exactly what the first design did and exactly what live
                // testing called out.
                setInfoOpen((v) => !v);
                setSearchOpen(false);
              }}
            >
              {infoOpen ? "Hide room info" : "Room info"}
            </ActionMenuItem>
            {/* The header-level session verb (room-activities design §2.5:
                sessions are verbs, and this one exists while the hub is
                closed). It rides the actions menu the header already owns —
                a second standing button is exactly the chrome live testing
                pared away — and yields to "Retro live — Join" the moment a
                session runs. The Activities surface applies the real gate
                (manage rights, room provisioning) when the verb lands. */}
            {ownUserId !== null &&
              canManageBoardRecords &&
              ceremoniesAvailable &&
              !retroLive &&
              !showActivities && (
                <ActionMenuItem
                  onSelect={() => {
                    setTabState({
                      signal: resetSignal,
                      tab: "activities",
                      join: false,
                      start: true,
                    });
                  }}
                >
                  Start retro
                </ActionMenuItem>
              )}
            <ActionMenuItem
              danger
              onSelect={() => {
                setConfirmingLeave(true);
              }}
            >
              Leave room
            </ActionMenuItem>
          </ActionMenu>
        )}
      </header>

      <ConnectionBanner />

      <div className="flex min-h-0 flex-1">
        {showActivities ? (
          <div className="relative flex min-w-0 flex-1 flex-col">
            <Suspense fallback={<ActivitiesLoading />}>
              <ActivitiesPanel
                // Remounts on a room change, so no board, grant or capture can be
                // carried across rooms by a surviving component.
                key={roomId}
                roomId={roomId}
                layer={dataLayer}
                userId={ownUserId}
                uploadMedia={uploadMedia}
                capabilityConfig={boardPolicy}
                {...(boards.enabled ? { boardServiceUserId: boards.wiring.serviceUserId } : {})}
                {...(design.enabled ? { designServiceUserId: design.wiring.serviceUserId } : {})}
                {...(workspace.enabled && room.data?.encryption.kind === "e2ee"
                  ? {
                      workspaceOrigin: workspace.wiring.origin,
                      ...(workspace.wiring.serviceUserId === null
                        ? {}
                        : { workspaceServiceUserId: workspace.wiring.serviceUserId }),
                    }
                  : {})}
                profile={profile}
                canManage={canManageBoardRecords}
                joinLive={joinLive}
                startIntent={startIntent}
                onBack={() => {
                  selectTab("chat");
                }}
              />
            </Suspense>
          </div>
        ) : (
          <div className="relative flex min-w-0 flex-1 flex-col">
            <div
              ref={containerRef}
              data-testid="timeline-scroll"
              className="min-h-0 flex-1 overflow-y-auto"
            >
              <TimelineBody
                isLoading={timeline.isLoading}
                isError={timeline.isError}
                errorMessage={timeline.error?.message}
                events={events}
                virtualizer={virtualizer}
                eventOffset={eventOffset}
                ownUserId={ownUserId}
                canRedactOthers={canRedactOthers}
                firstUnreadId={unread.firstUnreadId}
                onEdit={startEdit}
                hasOlder={hasOlder}
                animateEnterFor={animateEnterFor}
                jumpTargetId={jumpTargetId}
                onLoadOlder={() => {
                  // Anchor the current view before older messages prepend, so the
                  // load doesn't jump the scroll position.
                  recordAnchor();
                  setLimit((l) => l + TIMELINE_PAGE_SIZE);
                }}
              />
            </div>
            {unread.visible && (
              <button
                type="button"
                onClick={jumpToUnread}
                className="absolute left-1/2 top-2 -translate-x-1/2 rounded-full border border-border bg-primary px-3 py-1 text-xs font-medium text-primary-fg shadow-sm hover:opacity-90"
              >
                ↑ {unread.unreadCount} new {unread.unreadCount === 1 ? "message" : "messages"} since
                you left
              </button>
            )}
            {unseenTailCount > 0 && !atBottom && (
              // "↓ New messages": fresh tail events while scrolled up. Wrapper owns
              // the centering translate so the button's msg-in transform animation
              // can't fight it. Clicking follows to the bottom and dismisses.
              <div className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2">
                <button
                  type="button"
                  onClick={() => {
                    setUnseenTailCount(0);
                    scrollToBottom();
                  }}
                  className="animate-msg-in rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg shadow-elevated transition-transform duration-fast active:scale-[0.97]"
                >
                  ↓ New messages
                </button>
              </div>
            )}
          </div>
        )}
        {/* SHARED by both surfaces: info describes the room, so opening it
            never costs the user their open board. */}
        {infoOpen && (
          <aside
            id="room-info-panel"
            aria-label="Room information"
            // Full-screen overlay on mobile (covers the room view); a static side
            // panel on desktop. Owns the chrome (header + close) and scroll around
            // the plain RoomInfoPanel content.
            className="absolute inset-0 z-20 flex w-full flex-col border-border bg-surface md:static md:z-auto md:w-64 md:shrink-0 md:border-l"
          >
            <div className="flex items-center justify-between border-b border-border px-3 py-2">
              <h3 className="text-sm font-semibold">Room info</h3>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setInfoOpen(false);
                }}
                aria-label="Close room info"
              >
                ✕
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <RoomInfoPanel roomId={roomId} />
            </div>
          </aside>
        )}
        {searchOpen && !showActivities && (
          <RoomMessageSearch
            roomId={roomId}
            onClose={() => {
              setSearchOpen(false);
            }}
            onJump={jumpToEvent}
          />
        )}
      </div>

      {!showActivities && (
        // The typing status line sits in normal flow directly above the
        // composer border (its 30px slot is reserved whether or not anyone
        // is typing); the "↓ New messages" pill floats over the timeline —
        // the two never collide.
        <>
          <TypingIndicator roomId={roomId} events={events} ownUserId={ownUserId} />
          <Composer
            roomId={roomId}
            editing={editing}
            onCancelEdit={() => {
              setEditing(null);
            }}
          />
        </>
      )}
    </section>
  );
}

function TimelineBody({
  isLoading,
  isError,
  errorMessage,
  events,
  virtualizer,
  eventOffset,
  ownUserId,
  canRedactOthers,
  firstUnreadId,
  onEdit,
  hasOlder,
  animateEnterFor,
  jumpTargetId,
  onLoadOlder,
}: {
  isLoading: boolean;
  isError: boolean;
  errorMessage: string | undefined;
  events: EventDTO[];
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  /** 1 when a "Load older" row occupies index 0, else 0 — maps row index → event index. */
  eventOffset: number;
  ownUserId: string | null;
  canRedactOthers: boolean;
  /** First unread message id — a "New messages" divider renders above it. */
  firstUnreadId: string | null;
  onEdit: (event: EventDTO) => void;
  hasOlder: boolean;
  /** Whether a row is a genuinely-new tail arrival (enter pop) — see RoomView. */
  animateEnterFor: (index: number, event: EventDTO) => boolean;
  /** The row a jump landed on (left bar + flash), or null. */
  jumpTargetId: string | null;
  onLoadOlder: () => void;
}) {
  return (
    <AsyncStates
      isLoading={isLoading}
      isError={isError}
      errorMessage={errorMessage}
      isEmpty={events.length === 0}
      loadingLabel="Loading messages…"
      errorLabel="Couldn't load messages"
      emptyLabel="No messages yet. Be the first to say something."
      className="px-4 py-3 text-sm"
    >
      {/* Virtualized: a full-height spacer carries the scrollbar; only rows near the
          viewport render, each absolutely positioned at its measured offset and
          self-measuring via measureElement (which reads data-index). Each row is its
          own <ul> so the divider / message <li>s stay valid without one list spanning
          the spacer. Windowing is verified in a real browser (e2e/timeline.spec.ts). */}
      <div
        className="relative w-full py-1"
        style={{ height: `${String(virtualizer.getTotalSize())}px` }}
      >
        {virtualizer.getVirtualItems().map((row) => (
          <ul
            key={row.key}
            data-index={row.index}
            ref={virtualizer.measureElement}
            className="absolute left-0 top-0 w-full"
            style={{ transform: `translateY(${String(row.start)}px)` }}
          >
            {hasOlder && row.index === 0 ? (
              <li className="flex justify-center py-2">
                <Button variant="secondary" size="sm" onClick={onLoadOlder}>
                  Load older messages
                </Button>
              </li>
            ) : (
              <EventRow
                events={events}
                index={row.index - eventOffset}
                ownUserId={ownUserId}
                canRedactOthers={canRedactOthers}
                firstUnreadId={firstUnreadId}
                onEdit={onEdit}
                animateEnterFor={animateEnterFor}
                jumpTargetId={jumpTargetId}
              />
            )}
          </ul>
        ))}
      </div>
    </AsyncStates>
  );
}

/** One virtualized timeline row: an event's dividers (new day / unread) + its bubble. */
function EventRow({
  events,
  index,
  ownUserId,
  canRedactOthers,
  firstUnreadId,
  onEdit,
  animateEnterFor,
  jumpTargetId,
}: {
  events: EventDTO[];
  index: number;
  ownUserId: string | null;
  canRedactOthers: boolean;
  firstUnreadId: string | null;
  onEdit: (event: EventDTO) => void;
  animateEnterFor: (index: number, event: EventDTO) => boolean;
  jumpTargetId: string | null;
}) {
  const event = events.at(index);
  if (event === undefined) return null; // defensive; the virtualizer only yields valid indices
  // Bracket access (NOT .at): index-1 can be -1 for the first row, and .at(-1) would
  // wrap to the last event — here we want "no previous" (undefined).
  const prev = events[index - 1];
  const newDay = startsNewDay(prev, event);
  const isFirstUnread = event.id === firstUnreadId;
  return (
    <Fragment>
      {newDay && <DateDivider label={formatDayDivider(event.ts, Date.now())} />}
      {isFirstUnread && <UnreadDivider />}
      <MessageBubble
        event={event}
        ownUserId={ownUserId}
        canRedactOthers={canRedactOthers}
        // A divider (new day or unread boundary) breaks the group: the following
        // message shows its own sender/time header.
        continuation={!isFirstUnread && !newDay && isContinuation(prev, event)}
        animateEnter={animateEnterFor(index, event)}
        jumpTarget={event.id === jumpTargetId}
        onEdit={onEdit}
      />
    </Fragment>
  );
}

/** Centered date pill marking the start of a new calendar day in the timeline. */
function DateDivider({ label }: { label: string }) {
  return (
    <li className="flex items-center justify-center px-4 py-2" role="separator" aria-label={label}>
      <span className="rounded-full border border-border bg-surface px-2.5 py-0.5 text-xs font-medium text-fg-muted">
        {label}
      </span>
    </li>
  );
}

/** Inline boundary between already-read messages and the first unread one. */
function UnreadDivider() {
  return (
    <li className="flex items-center gap-2 px-4 py-1.5 text-primary" aria-label="New messages">
      <span className="h-px flex-1 bg-current opacity-40" aria-hidden="true" />
      <span className="text-xs font-medium">New messages</span>
      <span className="h-px flex-1 bg-current opacity-40" aria-hidden="true" />
    </li>
  );
}
