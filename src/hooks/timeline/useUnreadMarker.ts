import { useEffect, useState } from "react";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { useDataLayer } from "../../data/data-layer-context";

/**
 * Given the loaded events and the read marker, find the first unread message and
 * how many loaded events follow the marker. Returns no unread when the marker is
 * null (never read), not in the loaded window, or already the latest event.
 */
export function computeUnread(
  events: Pick<EventDTO, "id">[],
  markerId: string | null,
): { firstUnreadId: string | null; count: number } {
  if (markerId === null) return { firstUnreadId: null, count: 0 };
  const idx = events.findIndex((e) => e.id === markerId);
  if (idx < 0 || idx >= events.length - 1) return { firstUnreadId: null, count: 0 };
  return { firstUnreadId: events[idx + 1]?.id ?? null, count: events.length - 1 - idx };
}

export interface UnreadMarker {
  /** First unread message id, or null when there's nothing to catch up on. */
  firstUnreadId: string | null;
  /** Count of loaded messages after the read marker. */
  unreadCount: number;
  /** Whether to show the catch-up affordance right now. */
  visible: boolean;
  /** Retire the affordance for this visit (e.g. after the user jumps). */
  dismiss: () => void;
}

/**
 * Tracks the "catch up on what you missed" state for the open room.
 *
 * The read marker is captured once at room entry — read fresh from the data
 * layer (`getReadMarker`), before auto-mark-read advances it — so the baseline
 * stays "where you left off" for the whole visit, and re-entering the room picks
 * up the now-current marker (no stale cache). The affordance shows while you're
 * at the bottom with unread messages above; it retires once you engage (scroll
 * up to read them, or jump). Re-arms on the next room entry.
 */
export function useUnreadMarker(
  roomId: string,
  events: EventDTO[],
  atBottom: boolean,
): UnreadMarker {
  const dataLayer = useDataLayer();
  // undefined = not yet captured this visit; null = captured, no prior receipt.
  const [marker, setMarker] = useState<string | null | undefined>(undefined);
  // The unread snapshot taken once at entry. null = not computed yet. Snapshotting
  // (rather than recomputing against live events) means messages that arrive
  // after entry — your own sends included — never arm the "since you left"
  // prompt; it only reflects the backlog that was already there.
  const [snapshot, setSnapshot] = useState<{ firstUnreadId: string | null; count: number } | null>(
    null,
  );
  const [dismissed, setDismissed] = useState(false);

  // Capture the read marker once per room entry, then re-arm. Read imperatively
  // (not via a cached query) so it's always the marker as of entry.
  useEffect(() => {
    let cancelled = false;
    setMarker(undefined);
    setSnapshot(null);
    setDismissed(false);
    void dataLayer
      .getReadMarker(roomId)
      .then((m) => {
        if (!cancelled) setMarker(m);
      })
      .catch(() => {
        if (!cancelled) setMarker(null);
      });
    return () => {
      cancelled = true;
    };
  }, [roomId, dataLayer]);

  // Snapshot the unread once the marker is known and the timeline has loaded —
  // a single read of the backlog at entry, frozen for the visit.
  useEffect(() => {
    if (snapshot !== null || marker === undefined || events.length === 0) return;
    // useTimeline keeps the previous room's data while the new room loads
    // (keepPreviousData), so the events can briefly belong to the room we just
    // left. Only snapshot once they're this room's, else we'd freeze the wrong
    // backlog for the whole visit.
    if (!events.every((e) => e.roomId === roomId)) return;
    setSnapshot(computeUnread(events, marker));
  }, [snapshot, marker, events, roomId]);

  // Leaving the bottom (scrolling up to read, or jumping) retires the prompt.
  useEffect(() => {
    if (!atBottom) setDismissed(true);
  }, [atBottom]);

  const firstUnreadId = snapshot?.firstUnreadId ?? null;
  return {
    firstUnreadId,
    unreadCount: snapshot?.count ?? 0,
    visible: !dismissed && atBottom && firstUnreadId !== null,
    dismiss: () => {
      setDismissed(true);
    },
  };
}
