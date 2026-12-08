import { useEffect, useMemo, useRef, useState } from "react";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { useMembers } from "../../hooks/rooms/useMembers";
import { useTyping } from "../../hooks/timeline/useTyping";
import { localpartOf } from "../../lib/matrix-ids";

/**
 * Delayed-stop window (Element Web): when the typing set empties, the status
 * line lingers this long — a sender's message usually lands within it and the
 * abort below clears the line coincident with the message, so the common case
 * never reads as a hang.
 */
const STOP_DELAY_MS = 5000;
/** Content outlives visibility by one transition so the fade-OUT has text. */
const FADE_OUT_MS = 250;

interface TypingIndicatorProps {
  roomId: string;
  /**
   * RoomView's timeline window — watched so a message from a just-typing user
   * aborts the delayed stop the moment it arrives.
   */
  events: EventDTO[];
  /** The session's own user id — filtered out of the typers at render. */
  ownUserId: string | null;
}

/**
 * Typing status line (dossier demo 01, org-first amendment: STATUS-LINE school
 * at every room size — never a bubble). An outer slot reserves 30px above the
 * composer (zero layout shift, Element X); the inner row fades/lifts in
 * (opacity + translateY(3px) → 0) while anyone else types. The WORDS are the
 * indicator — the trailing dots are garnish and drop away under reduced motion
 * (the global RM guard would freeze them mid-bounce, which reads broken).
 */
export function TypingIndicator({ roomId, events, ownUserId }: TypingIndicatorProps) {
  const { userIds } = useTyping(roomId);
  const members = useMembers(roomId).data;
  const typingOthers = useMemo(
    () => userIds.filter((id) => id !== ownUserId),
    [userIds, ownUserId],
  );
  // Joined key so the live-set effect keys on CONTENT, not array identity.
  const liveKey = typingOthers.join("\n");

  // The typer set currently ON SCREEN. Lags the live set on the way down: the
  // delayed-stop timer keeps it for up to 5s after the set empties.
  const [displayed, setDisplayedState] = useState<string[]>([]);
  const displayedRef = useRef<string[]>([]);
  const setDisplayed = (ids: string[]): void => {
    displayedRef.current = ids;
    setDisplayedState(ids);
  };
  // A pending delayed stop: who was typing, the timeline length when they
  // stopped (message-arrival abort baseline), the wall-clock arming time
  // (same-sync race fallback), and the timer handle.
  const stopRef = useRef<{
    ids: string[];
    eventsLength: number;
    armedAt: number;
    timer: number;
  } | null>(null);
  // Live mirror of the timeline window so the live-set effect can baseline the
  // stop WITHOUT depending on `events` (a timeline update must never restart a
  // pending stop — the abort below relies on the original baseline).
  const eventsRef = useRef<EventDTO[]>(events);
  eventsRef.current = events;
  const clearStop = (): void => {
    if (stopRef.current !== null) {
      clearTimeout(stopRef.current.timer);
      stopRef.current = null;
    }
  };

  // A room switch must never carry the previous room's typers (or its stop
  // timer) across. Declared before the live-set effect so it runs first.
  useEffect(() => {
    clearStop();
    setDisplayed([]);
  }, [roomId]);

  // Live set → display set. Non-empty shows immediately; the transition to
  // empty starts the delayed-stop timer instead of hiding at once.
  useEffect(() => {
    if (typingOthers.length > 0) {
      clearStop();
      setDisplayed(typingOthers);
      return undefined;
    }
    const prev = displayedRef.current;
    if (prev.length === 0 || stopRef.current !== null) return undefined;
    const timer = window.setTimeout(() => {
      stopRef.current = null;
      setDisplayed([]);
    }, STOP_DELAY_MS);
    stopRef.current = {
      ids: prev,
      eventsLength: eventsRef.current.length,
      armedAt: Date.now(),
      timer,
    };
    return clearStop;
  }, [liveKey, roomId, typingOthers]);

  // Message-arrival abort: a just-typing user's message landing during the
  // delayed stop clears the line coincident with the message — no jumpiness.
  // Two checks: (a) events appended after the stop armed (the clean case), and
  // (b) any event from a stop-id user stamped at/after arming — the typer's
  // message and their typing=false usually land in the SAME sync, so the
  // message can be inside the length baseline before the typing refetch
  // resolves; a 10s skew window keeps old history from false-aborting.
  useEffect(() => {
    const stop = stopRef.current;
    if (stop === null) return;
    const appended = events.slice(stop.eventsLength);
    const coincident = events.some(
      (e) => stop.ids.includes(e.senderId) && e.ts >= stop.armedAt - 10_000,
    );
    if (appended.some((e) => stop.ids.includes(e.senderId)) || coincident) {
      clearStop();
      setDisplayed([]);
    }
    // liveKey: re-evaluate the moment the stop arms (events alone may not
    // change again in the same-sync race — everything already landed).
  }, [events, liveKey]);

  // Content lags visibility by one transition so the line fades OUT with its
  // names still rendered (clearing both at once would snap).
  const [contentIds, setContentIds] = useState<string[]>([]);
  useEffect(() => {
    if (displayed.length > 0) {
      setContentIds(displayed);
      return undefined;
    }
    if (contentIds.length === 0) return undefined;
    const timer = setTimeout(() => {
      setContentIds([]);
    }, FADE_OUT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [displayed, contentIds]);

  const memberById = useMemo(() => {
    const map = new Map<string, { displayName: string; avatarMxc?: string }>();
    for (const m of members ?? []) map.set(m.userId, m);
    return map;
  }, [members]);
  const nameOf = (userId: string): string =>
    memberById.get(userId)?.displayName ?? localpartOf(userId);

  const visible = displayed.length > 0;
  const shown = contentIds.slice(0, 2);

  return (
    // The slot reserves its height whether or not anyone is typing.
    <div role="status" aria-live="polite" className="flex min-h-[30px] items-center px-4">
      <div
        className={`flex items-center gap-1.5 transition-[opacity,transform] duration-200 ease-out ${
          visible ? "translate-y-0 opacity-100" : "translate-y-[3px] opacity-0"
        }`}
      >
        {contentIds.length > 0 && (
          <>
            <span className="flex items-center">
              {shown.map((id) => (
                <span key={id} className="-ml-1.5 first:ml-0">
                  <MediaAvatar name={nameOf(id)} mxc={memberById.get(id)?.avatarMxc} size="xs" />
                </span>
              ))}
            </span>
            <span className="text-xs text-fg-muted">
              <TypingLine names={shown.map(nameOf)} total={contentIds.length} />
            </span>
            <span
              aria-hidden="true"
              className="inline-flex items-center gap-[3px] motion-reduce:hidden"
            >
              <span className="size-1 animate-typing-dot rounded-full bg-fg-muted" />
              <span className="size-1 animate-typing-dot rounded-full bg-fg-muted [animation-delay:150ms]" />
              <span className="size-1 animate-typing-dot rounded-full bg-fg-muted [animation-delay:300ms]" />
            </span>
          </>
        )}
      </div>
    </div>
  );
}

/** 'Alice is typing…' / 'Alice and Bob are typing…' / 'Alice, Bob +2 are typing…'. */
function TypingLine({ names, total }: { names: string[]; total: number }) {
  const first = <strong className="font-semibold text-fg">{names[0]}</strong>;
  if (total === 1) return <>{first} is typing…</>;
  const second = <strong className="font-semibold text-fg">{names[1]}</strong>;
  if (total === 2)
    return (
      <>
        {first} and {second} are typing…
      </>
    );
  return (
    <>
      {first}, {second} +{total - 2} are typing…
    </>
  );
}
