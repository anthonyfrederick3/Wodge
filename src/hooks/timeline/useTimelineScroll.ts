import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { EventDTO } from "@chat/contracts/dtos/timeline";

/** Px from the bottom within which we consider the user "following" the timeline. */
const NEAR_BOTTOM_PX = 100;

interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** True when the scroll position is within `threshold` px of the bottom. */
export function isNearBottom(el: ScrollMetrics, threshold = NEAR_BOTTOM_PX): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

/**
 * scrollTop that keeps the current viewport pinned to the same content after
 * older messages are prepended (the list grew taller above the fold). Given the
 * pre-prepend height/position and the new height, shift down by the delta.
 */
export function anchoredScrollTop(
  before: { scrollHeight: number; scrollTop: number },
  newScrollHeight: number,
): number {
  return newScrollHeight - before.scrollHeight + before.scrollTop;
}

export interface TimelineScroll {
  /** Call right before triggering a "load older" fetch so position can be restored. */
  recordAnchor: () => void;
  /**
   * Whether the viewport is near the bottom (i.e. the user is "following" the
   * latest). Drives read state: don't advance the read marker while the user has
   * scrolled up to read history. Starts true (a room opens at the bottom).
   */
  atBottom: boolean;
}

/**
 * Drives the timeline's scroll position:
 *  - jump to the latest message when a room first loads (and on room switch),
 *  - follow new messages only when the user is already near the bottom (so it
 *    doesn't yank you away while you're reading history),
 *  - preserve position when older messages are prepended via "load older".
 *
 * Works over the VIRTUALIZED timeline: only visible rows are in the DOM, but the
 * scroll container's `scrollHeight`/`scrollTop` still reflect the virtualizer's full
 * spacer, so `anchoredScrollTop` (distance-from-bottom) survives a prepend even when
 * the newly-added rows are only estimated — the estimate offsets `scrollTop` and the
 * row positions by the same amount, so it cancels. Bottom-scrolling is delegated to
 * `scrollToBottom` (the virtualizer's `scrollToIndex(last, 'end')`), which re-adjusts
 * as rows measure — more robust than a sentinel `scrollIntoView` under estimation.
 *
 * The pure decisions live in `isNearBottom` / `anchoredScrollTop` (unit-tested); the
 * effects here just read/write the live DOM (jsdom has no layout).
 *
 * @param containerRef the scrolling container (owned by the caller, shared with the
 *   virtualizer's `getScrollElement`).
 * @param scrollToBottom scrolls the newest row fully into view (virtualizer-backed).
 */
export function useTimelineScroll(
  roomId: string,
  events: EventDTO[],
  containerRef: React.RefObject<HTMLDivElement | null>,
  scrollToBottom: () => void,
): TimelineScroll {
  const nearBottomRef = useRef(true);
  const initializedRoomRef = useRef<string | null>(null);
  const firstIdRef = useRef<string | undefined>(undefined);
  const lastIdRef = useRef<string | undefined>(undefined);
  const anchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  // Mirrors nearBottomRef as state so consumers (read state) react to the
  // flip. setState bails on an unchanged boolean, so this re-renders only when
  // following starts/stops — not on every scroll pixel.
  const [atBottom, setAtBottom] = useState(true);

  // Keep `nearBottomRef` current so the layout effect knows whether to follow a
  // newly-arrived message without re-rendering on every scroll.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onScroll = (): void => {
      const near = isNearBottom(el);
      nearBottomRef.current = near;
      setAtBottom(near);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
    };
  }, [containerRef]);

  // Reset per-room scroll state when switching rooms.
  useEffect(() => {
    initializedRoomRef.current = null;
    nearBottomRef.current = true;
    setAtBottom(true);
    firstIdRef.current = undefined;
    lastIdRef.current = undefined;
    anchorRef.current = null;
  }, [roomId]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || events.length === 0) return;
    const firstId = events[0]?.id;
    const lastId = events[events.length - 1]?.id;

    if (initializedRoomRef.current !== roomId) {
      // First page of messages for this room → land at the latest.
      scrollToBottom();
      initializedRoomRef.current = roomId;
    } else if (anchorRef.current && firstId !== firstIdRef.current) {
      // Older messages prepended (load-older) → keep the viewport in place. Preserving
      // distance-from-bottom is exact when scrollHeight is exact, but under
      // virtualization the just-prepended (overscan) rows are only ESTIMATED at first
      // and measure a frame later, shifting scrollHeight. Apply now, then RE-APPLY once
      // those measurements settle so the anchor doesn't drift by the estimate error.
      const anchor = anchorRef.current;
      anchorRef.current = null;
      const apply = (): void => {
        const c = containerRef.current;
        if (c) c.scrollTop = anchoredScrollTop(anchor, c.scrollHeight);
      };
      // Apply immediately, then re-apply across the next couple of frames: the
      // virtualizer measures the newly-prepended overscan rows over subsequent frames
      // and nudges scrollTop to compensate for each estimate→actual delta, which would
      // otherwise drag the anchor. Re-applying settles it back deterministically.
      apply();
      requestAnimationFrame(() => {
        apply();
        requestAnimationFrame(apply);
      });
    } else if (lastId !== lastIdRef.current && nearBottomRef.current) {
      // A new message at the tail and we were following → stay at the bottom.
      scrollToBottom();
    }

    firstIdRef.current = firstId;
    lastIdRef.current = lastId;
  }, [roomId, events, containerRef, scrollToBottom]);

  const recordAnchor = (): void => {
    const el = containerRef.current;
    if (el) anchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
  };

  return { recordAnchor, atBottom };
}
