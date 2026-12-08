import { memo, useEffect, useRef, useState } from "react";
import { useIsMutating } from "@tanstack/react-query";
import type { EventDTO, EventShieldDTO, ReactionDTO } from "@chat/contracts/dtos/timeline";
import { useAddReaction, useRemoveReaction } from "../../hooks/timeline/useReactions";
import { useResendMessage, useCancelMessage } from "../../hooks/timeline/useOutbound";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { MessageActions } from "./MessageActions";
import { LockIcon } from "../primitives/icons";

/**
 * Delay before a still-pending message shows "Sending…". A fast send resolves
 * (and this bubble unmounts / flips to "sent") before this fires, so the
 * indicator never flashes for the common quick case.
 */
const SENDING_INDICATOR_DELAY_MS = 2000;

/** Human copy per authenticity-shield reason (tooltip + accessible name). */
const SHIELD_COPY: Record<EventShieldDTO["code"], string> = {
  unverified_identity: "Encrypted by an unverified user",
  unsigned_device: "Encrypted by a device its owner hasn’t verified",
  unknown_device: "Encrypted by an unknown or deleted device",
  authenticity_not_guaranteed:
    "The authenticity of this message can’t be guaranteed on this device",
  verification_violation: "The sender was previously verified but changed their identity",
  mismatched_sender: "The sender doesn’t match the device that sent the message keys",
  sent_in_clear: "Not encrypted — this message may not be authentic",
  unknown: "This message’s authenticity can’t be confirmed",
};

/**
 * The per-message authenticity warning (E2EE): a small ⚠ whose colour carries
 * severity (red = problem, muted = caveat) and whose tooltip/accessible name
 * carries the reason. Absent entirely for authentic / unencrypted messages —
 * silence means nothing to warn about, so the common case stays clean.
 */
function MessageShield({ shield }: { shield: EventShieldDTO }) {
  const copy = SHIELD_COPY[shield.code];
  return (
    <span
      role="img"
      aria-label={`Authenticity warning: ${copy}`}
      title={copy}
      className={`text-xs ${shield.colour === "red" ? "text-danger" : "text-fg-muted"}`}
    >
      {"⚠︎"}
    </span>
  );
}

/**
 * Render one timeline event as a chat row (comms-app style, not chat bubbles):
 * a left avatar gutter, then the sender name + time and the message text. Every
 * message is left-aligned regardless of author — identity reads from the avatar
 * and name, not colour/side. `isOwn` only gates edit/delete, not layout.
 *
 * Grouped continuations drop the avatar/name header and show the time on hover
 * in the gutter (the exact time is always on the row's hover title). Reaction
 * pills are always visible; the hover toolbar (quick-react, more reactions,
 * edit/delete) floats at the row's top-right so it never covers the text.
 * Already-redacted messages expose no actions.
 */
interface MessageBubbleProps {
  event: EventDTO;
  ownUserId: string | null;
  /**
   * Whether the viewer may redact *other* users' messages here — i.e. their
   * power level meets the room's redact threshold. `RoomView` derives it.
   */
  canRedactOthers?: boolean;
  /**
   * Part of a run from the same sender within a short window — render tight with
   * no sender/time header (declutter). The exact time stays available on hover.
   */
  continuation?: boolean;
  /**
   * This row is a genuinely NEW tail arrival (RoomView tracks seen event ids —
   * under virtualization "mounted" ≠ "new"). Enter with the dossier msg-in pop.
   * Read once, on mount: RoomView flips it back to false after marking the id
   * seen, and the mount-time capture is what keeps re-renders from cutting the
   * animation short.
   */
  animateEnter?: boolean;
  /** Current jump target (search / unread / global jump): left bar + bg flash. */
  jumpTarget?: boolean;
  onEdit?: (event: EventDTO) => void;
}

function MessageBubbleImpl({
  event,
  ownUserId,
  canRedactOthers = false,
  continuation = false,
  animateEnter = false,
  jumpTarget = false,
  onEdit,
}: MessageBubbleProps) {
  const isOwn = event.senderId === ownUserId;
  const isRedacted = event.content.kind === "redacted";
  const canReact = event.status === "sent" && !isRedacted;
  const canEdit = isOwn && canReact && event.content.kind === "text" && onEdit !== undefined;
  // Delete your own message, or anyone's if you have redact rights in this room.
  const canDelete = canReact && (isOwn || canRedactOthers);
  const add = useAddReaction();
  const remove = useRemoveReaction();
  // Touch has no hover/focus, so a tap on the bubble toggles its toolbar.
  // Desktop keeps hover/keyboard (mouse taps don't toggle).
  const liRef = useRef<HTMLLIElement>(null);
  // Row mount time: reaction pills that arrive WITH the row (initial load,
  // virtualized remount) prime quiet; a pill created later by an optimistic
  // add (demo 10) must pop on arrival. 1s covers the row's own entrance.
  const mountedAtRef = useRef(Date.now());
  const [tapRevealed, setTapRevealed] = useState(false);
  // Pinned visible while a delete confirmation is active (the ⋯ menu closing
  // would otherwise hide the toolbar and its inline confirm).
  const [confirmPinned, setConfirmPinned] = useState(false);
  // Enter pop: captured on MOUNT (the class must be present on the row's first
  // render — CSS animations don't restart on re-render without a class change,
  // and RoomView flips the prop false once it marks the id seen).
  const [enterAnim] = useState(animateEnter);
  // One-shot shake when a send FAILS (transitions into "failed" — a row that
  // mounts already failed, e.g. on reload, doesn't shake). The class comes off
  // on animationend so a later fail of the same row can re-fire it.
  const [shake, setShake] = useState(false);
  const prevStatusRef = useRef(event.status);
  useEffect(() => {
    const becameFailed = event.status === "failed" && prevStatusRef.current !== "failed";
    prevStatusRef.current = event.status;
    if (becameFailed) setShake(true);
  }, [event.status]);
  // Jump-target flash: start colored, release on the next frame — the 2s
  // background-color transition on the row does the fade (keyframeless).
  const [flashArmed, setFlashArmed] = useState(jumpTarget);
  useEffect(() => {
    if (!jumpTarget) {
      setFlashArmed(false);
      return;
    }
    setFlashArmed(true);
    const raf = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setFlashArmed(false);
      });
    });
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [jumpTarget]);
  // Gate "Sending…" behind a short delay so quick sends don't flash it.
  const [showSending, setShowSending] = useState(false);
  useEffect(() => {
    if (event.status !== "pending") {
      setShowSending(false);
      return;
    }
    const timer = setTimeout(() => {
      setShowSending(true);
    }, SENDING_INDICATOR_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [event.status]);

  useEffect(() => {
    if (!tapRevealed) return;
    function onDown(e: PointerEvent) {
      const target = e.target instanceof Element ? e.target : null;
      // Keep open while interacting with this message or its ⋯ menu (a portal).
      if (target && (liRef.current?.contains(target) || target.closest('[role="menu"]'))) return;
      setTapRevealed(false);
    }
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("pointerdown", onDown);
    };
  }, [tapRevealed]);

  function toggle(reaction: ReactionDTO) {
    if (reaction.reactedByMe)
      remove.mutate({ roomId: event.roomId, eventId: event.id, emoji: reaction.emoji });
    else add.mutate({ roomId: event.roomId, eventId: event.id, emoji: reaction.emoji });
  }

  // Dossier demo 10 (Telegram grammar): double-click / double-tap quick-reacts
  // 👍 — forceOn (it never removes; the pill's own click un-reacts). The
  // optimistic cache patch makes the pill pop on the tap, not a sync later.
  function quickReact() {
    if (!canReact) return;
    const existing = event.reactions.find((r) => r.emoji === "👍");
    if (existing?.reactedByMe) return;
    add.mutate({ roomId: event.roomId, eventId: event.id, emoji: "👍" });
  }

  // A membership change (join/leave/kick/ban/…) renders as a centered SYSTEM notice, not a message
  // bubble — so participants can see who enters/leaves while sensitive material is discussed.
  if (event.content.kind === "membership") {
    return <MembershipNotice content={event.content} actor={event.senderDisplayName} />;
  }

  const exactTitle =
    Number.isFinite(event.ts) && event.ts > 0 ? new Date(event.ts).toLocaleString() : undefined;
  const failed = event.status === "failed";

  return (
    <li
      ref={liRef}
      id={`event-${event.id}`}
      onAnimationEnd={(e) => {
        // One-shot: drop the shake class once it has played so it can re-fire.
        if (e.animationName === "shake") setShake(false);
      }}
      className={`group relative transition-[background-color] hover:bg-surface-muted/40 ${
        // The jump flash fades over ~2s; every other row's hover wash is 120ms.
        jumpTarget ? "duration-[2000ms]" : "duration-fast"
      } ${continuation ? "py-0.5" : "pb-0.5 pt-2"}${enterAnim ? " animate-msg-in" : ""}${
        failed ? " bg-danger-bg" : ""
      }${shake ? " animate-shake" : ""}${jumpTarget && flashArmed ? " bg-primary/15" : ""}`}
    >
      {jumpTarget && (
        // Left accent bar: persists while this row is the current jump target,
        // outliving the 2s background flash (RM parity — the signal is the bar).
        <span aria-hidden="true" className="absolute bottom-0 left-0 top-0 w-0.5 bg-primary" />
      )}
      {/* content-visibility:auto lets the browser skip layout/paint for off-screen
          row content (engine-level virtualization) while keeping every row in the
          DOM — so scrollIntoView/getElementById jumps, load-older anchor restore,
          and follow-to-bottom keep working. Keep it on this inner wrapper instead
          of the <li>: content-visibility implies paint containment, and the
          toolbar intentionally overflows above the row. */}
      <div className="flex gap-3 px-4 [content-visibility:auto] [contain-intrinsic-size:auto_3rem]">
        {/* Left gutter: avatar for a group's first message; on a continuation the
            exact-minute time appears here on hover (under where the avatar sits). */}
        <div className="relative w-10 shrink-0">
          {continuation ? (
            <time
              dateTime={new Date(event.ts).toISOString()}
              {...(exactTitle ? { title: exactTitle } : {})}
              className={`absolute right-0 top-0.5 whitespace-nowrap text-[10px] leading-4 text-fg-muted ${
                // Shown on hover (desktop) or after a touch tap (mobile has no hover).
                tapRevealed ? "block" : "hidden group-hover:block"
              }`}
            >
              {formatTime(event.ts)}
            </time>
          ) : (
            <MediaAvatar name={event.senderDisplayName} mxc={event.senderAvatarMxc} />
          )}
        </div>

        <div className="min-w-0 flex-1">
          {!continuation && (
            <div className="flex items-baseline gap-2">
              <span className="text-sm font-semibold text-fg">{event.senderDisplayName}</span>
              <time className="text-xs text-fg-muted" dateTime={new Date(event.ts).toISOString()}>
                {formatTime(event.ts)}
              </time>
              {event.edit && (
                <span className="text-xs text-fg-muted" title={editedTitle(event)}>
                  (edited)
                </span>
              )}
              {event.shield && <MessageShield shield={event.shield} />}
            </div>
          )}
          <div
            {...(exactTitle ? { title: exactTitle } : {})}
            // touch-action:manipulation kills the 300ms tap delay and lets
            // double-tap fire dblclick (quick-react) instead of zooming.
            className="text-fg [touch-action:manipulation]"
            onDoubleClick={() => {
              quickReact();
            }}
            onPointerUp={(e) => {
              // Touch has no hover: a tap reveals this row's time (gutter) and, when
              // reactions are allowed, its toolbar. Mouse uses hover, so ignore it.
              if (e.pointerType === "touch") setTapRevealed((v) => !v);
            }}
          >
            <Content event={event} />
            {continuation && event.edit && (
              <span className="ml-1 text-xs text-fg-muted" title={editedTitle(event)}>
                (edited)
              </span>
            )}
            {/* Continuations have no header row — the warning rides the content. */}
            {continuation && event.shield && (
              <span className="ml-1">
                <MessageShield shield={event.shield} />
              </span>
            )}
          </div>
          {showSending && (
            <p className="text-xs text-fg-muted" aria-live="polite">
              Sending…
            </p>
          )}
          {event.status === "failed" && event.txnId !== undefined && (
            <FailedActions
              roomId={event.roomId}
              txnId={event.txnId}
              {...(event.failure ? { reason: event.failure.reason } : {})}
            />
          )}
          {event.reactions.length > 0 && (
            <ul className="mt-1 flex flex-wrap items-center gap-1">
              {event.reactions.map((reaction) => (
                <li key={reaction.emoji}>
                  <ReactionPill
                    eventId={event.id}
                    reaction={reaction}
                    disabled={!canReact}
                    quietOnMount={Date.now() - mountedAtRef.current < 1000}
                    onToggle={() => {
                      toggle(reaction);
                    }}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {canReact && (
        // Floats at the row's top-right, raised above the text so it never covers
        // the message. Revealed on hover, keyboard focus, or a touch tap. While
        // hidden it's `pointer-events-none` so taps fall through to the message.
        <div
          className={`absolute -top-3 right-2 z-10 transition-[opacity,transform] duration-fast ${
            tapRevealed || confirmPinned
              ? "translate-y-0 opacity-100"
              : "pointer-events-none translate-y-0.5 opacity-0 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:translate-y-0 group-focus-within:opacity-100"
          }`}
        >
          <MessageActions
            event={event}
            canEdit={canEdit}
            canDelete={canDelete}
            isOwn={isOwn}
            onConfirmingDeleteChange={setConfirmPinned}
            {...(onEdit ? { onEdit } : {})}
          />
        </div>
      )}
    </li>
  );
}

/**
 * Memoised so a timeline re-render (any event changing, or the window growing on
 * "load older") only re-renders the bubbles that actually changed. `useTimeline`
 * rebuilds the events array on every refetch, so the `event` objects get fresh
 * identities even when their content is unchanged — a default shallow `memo`
 * would still re-render everything. This comparator compares the *rendered*
 * fields by value instead. `onEdit` must be a stable reference (RoomView wraps it
 * in `useCallback`) or the comparator's `===` on it defeats the memo.
 */
export const MessageBubble = memo(MessageBubbleImpl, propsEqual);

function propsEqual(a: MessageBubbleProps, b: MessageBubbleProps): boolean {
  return (
    a.ownUserId === b.ownUserId &&
    a.canRedactOthers === b.canRedactOthers &&
    a.continuation === b.continuation &&
    // animateEnter flips true once per row (then back to false once seen — the
    // bubble captures the mount-time value, so neither flip restarts the pop).
    a.animateEnter === b.animateEnter &&
    a.jumpTarget === b.jumpTarget &&
    a.onEdit === b.onEdit &&
    eventEqual(a.event, b.event)
  );
}

/** Value-equality over the `EventDTO` fields `MessageBubble` actually renders. */
function eventEqual(a: EventDTO, b: EventDTO): boolean {
  return (
    a.id === b.id &&
    a.roomId === b.roomId &&
    a.ts === b.ts &&
    a.status === b.status &&
    a.txnId === b.txnId &&
    a.senderId === b.senderId &&
    a.senderDisplayName === b.senderDisplayName &&
    a.senderAvatarMxc === b.senderAvatarMxc &&
    a.edit?.editedAt === b.edit?.editedAt &&
    a.failure?.reason === b.failure?.reason &&
    a.shield?.colour === b.shield?.colour &&
    a.shield?.code === b.shield?.code &&
    contentEqual(a.content, b.content) &&
    reactionsEqual(a.reactions, b.reactions)
  );
}

function contentEqual(a: EventDTO["content"], b: EventDTO["content"]): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "text") return a.plain === (b as { plain: string }).plain;
  if (a.kind === "redacted") return a.reason === (b as { reason?: string }).reason;
  if (a.kind === "unknown") return a.raw === (b as { raw: string }).raw;
  if (a.kind === "membership") {
    // A live Set can update the resolved display name / change under the same event id, so compare
    // the rendered fields — kind alone would keep a stale system notice (audit-6 P3).
    const bm = b as Extract<EventDTO["content"], { kind: "membership" }>;
    return a.change === bm.change && a.userId === bm.userId && a.displayName === bm.displayName;
  }
  // image/file/encrypted render a fixed placeholder — kind equality is enough.
  return true;
}

/** Reactions are equal when the rendered fields (emoji/count/mine) all match. */
function reactionsEqual(a: ReactionDTO[], b: ReactionDTO[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((r, i) => {
    // Lengths were compared above, so `o` is present — but a guard is cheaper
    // than an assertion and turns a future off-by-one into `false` rather than
    // a crash mid-render.
    const o = b[i];
    // Only the first `?.` is needed: `r.emoji` is a string, so comparing it to
    // `undefined` is false and short-circuits — which narrows `o` for the rest.
    return r.emoji === o?.emoji && r.count === o.count && r.reactedByMe === o.reactedByMe;
  });
}

/** Tooltip for the (edited) marker. */
function editedTitle(event: EventDTO): string {
  return event.edit ? `Edited ${new Date(event.edit.editedAt).toLocaleString()}` : "";
}

function ReactionPill({
  eventId,
  reaction,
  disabled,
  quietOnMount = true,
  onToggle,
}: {
  eventId: string;
  reaction: ReactionDTO;
  disabled: boolean;
  /** Pills arriving with a freshly-mounted row prime quiet (no pop storm on
   * room open / virtualized remount); a pill created later — an optimistic
   * add — pops on arrival (demo 10). */
  quietOnMount?: boolean;
  onToggle: () => void;
}) {
  const pending = useIsMutating({
    mutationKey: ["reaction"],
    predicate: (m) => {
      const v = m.state.variables as { eventId?: string; emoji?: string } | undefined;
      return v?.eventId === eventId && v.emoji === reaction.emoji;
    },
  });
  // One-shot pops, re-fireable: the class goes on when the value CHANGES and
  // comes off on animationend, so the next change plays it again. The ref is
  // primed on mount, so pills that render with the timeline don't all pop.
  const [pop, setPop] = useState(false);
  const [bump, setBump] = useState(false);
  const prevRef = useRef(
    quietOnMount
      ? { count: reaction.count, reactedByMe: reaction.reactedByMe }
      : { count: 0, reactedByMe: false },
  );
  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { count: reaction.count, reactedByMe: reaction.reactedByMe };
    if (prev.count !== reaction.count) setBump(true);
    if (prev.reactedByMe !== reaction.reactedByMe) setPop(true);
  }, [reaction.count, reaction.reactedByMe]);
  return (
    <button
      type="button"
      aria-pressed={reaction.reactedByMe}
      disabled={disabled || pending > 0}
      onClick={onToggle}
      onAnimationEnd={(e) => {
        if (e.animationName === "pill-pop") setPop(false);
      }}
      // Dimmed for a capability the user LACKS, never for a press still in
      // flight: both states disable the button, but they mean different
      // things and only one is worth showing. Reacting is fast and repeatable,
      // so styling the in-flight window as unavailable made spamming a
      // reaction flash grey — punishing the interaction the control invites,
      // for a round-trip the count's own bump already reports.
      className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-transform duration-fast active:scale-[0.97]${
        disabled ? " opacity-50" : ""
      }${pop ? " animate-pill-pop" : ""} ${
        reaction.reactedByMe ? "border-primary bg-primary/10 text-primary" : "border-border text-fg"
      }`}
    >
      <span>{reaction.emoji}</span>
      <span
        onAnimationEnd={(e) => {
          if (e.animationName === "count-bump") setBump(false);
        }}
        className={`inline-block min-w-[1ch] tabular-nums${bump ? " animate-count-bump" : ""}`}
      >
        {reaction.count}
      </span>
    </button>
  );
}

/**
 * The failed-send affordance (dossier fail line): a danger badge + "Not
 * delivered" with Retry / Cancel. Retry re-queues the same local echo (same
 * txnId); Cancel discards it. While a retry is in flight the buttons swap to a
 * spinner (role=status); while a cancel is in flight they stay but disable, so
 * a double-tap can't fire two requests against the same echo.
 */
function FailedActions({
  roomId,
  txnId,
  reason,
}: {
  roomId: string;
  txnId: string;
  reason?: string;
}) {
  const resend = useResendMessage();
  const cancel = useCancelMessage();
  return (
    <div className="mt-[0.2rem] flex items-center gap-[0.45rem] text-xs text-danger" role="alert">
      <span
        aria-hidden="true"
        className="inline-grid size-[15px] shrink-0 place-items-center rounded-full bg-danger text-[0.65rem] font-bold leading-none text-white"
      >
        !
      </span>
      <span title={reason}>Not delivered</span>
      {resend.isPending ? (
        <span role="status" aria-label="Retrying" className="flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block size-3 animate-spin-arc rounded-full border border-danger/40 border-t-danger"
          />
          Retrying…
        </span>
      ) : (
        <>
          <button
            type="button"
            disabled={cancel.isPending}
            onClick={() => {
              resend.mutate({ roomId, txnId });
            }}
            className="font-medium underline underline-offset-2 disabled:opacity-50"
          >
            Retry
          </button>
          <button
            type="button"
            disabled={cancel.isPending}
            onClick={() => {
              cancel.mutate({ roomId, txnId });
            }}
            className="text-fg-muted underline underline-offset-2 disabled:opacity-50"
          >
            Cancel
          </button>
        </>
      )}
    </div>
  );
}

/** A centered, muted system line for a membership change (join/leave/kick/ban/…). */
function MembershipNotice({
  content,
  actor,
}: {
  content: Extract<EventDTO["content"], { kind: "membership" }>;
  actor: string;
}) {
  return (
    <li role="note" className="px-4 py-1 text-center text-xs text-fg-muted">
      {membershipText(content, actor)}
    </li>
  );
}

function membershipText(
  content: Extract<EventDTO["content"], { kind: "membership" }>,
  actor: string,
): string {
  const who = content.displayName;
  switch (content.change) {
    case "joined":
      return `${who} joined the room`;
    case "left":
      return `${who} left the room`;
    case "invited":
      return `${actor} invited ${who}`;
    case "kicked":
      return `${who} was removed by ${actor}`;
    case "banned":
      return `${who} was banned by ${actor}`;
    case "unbanned":
      return `${who} was unbanned by ${actor}`;
    case "declined":
      return `${who} declined the invitation`;
    default:
      return `${who}: membership changed`;
  }
}

function Content({ event }: { event: EventDTO }) {
  switch (event.content.kind) {
    case "text":
      return <p className="whitespace-pre-wrap text-sm">{event.content.plain}</p>;
    case "redacted":
      return (
        <p className="text-sm italic opacity-70">
          {event.content.reason ? `Message deleted (${event.content.reason})` : "Message deleted"}
        </p>
      );
    case "encrypted":
      return (
        <p className="text-sm italic text-fg-muted">
          <LockIcon className="mr-1 inline align-[-0.125em]" /> Encrypted message — can’t be shown
          (no keys).
        </p>
      );
    case "image":
    case "file":
    case "unknown":
      return (
        <p className="text-sm italic opacity-70">
          [unsupported message type:{" "}
          {event.content.kind === "unknown" ? event.content.raw : event.content.kind}]
        </p>
      );
  }
}

function formatTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
