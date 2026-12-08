import { useEffect, useRef, useState } from "react";
import { useMutationState } from "@tanstack/react-query";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { useAddReaction, useRemoveReaction } from "../../hooks/timeline/useReactions";
import { useRedactEvent, useRedactMessage } from "../../hooks/timeline/useRedactMessage";
import { ReactionPicker } from "./ReactionPicker";
import { ActionMenu, ActionMenuItem } from "../primitives/ActionMenu";
import { InlineConfirm } from "../primitives/InlineConfirm";

/** One-click common reactions surfaced in the hover toolbar. */
const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "😮"];

interface MessageActionsProps {
  event: EventDTO;
  /** Edit appears only for the author's own messages. */
  canEdit: boolean;
  /**
   * Whether Delete is offered. True for your own messages and for
   * moderators/admins on anyone's message (`MessageBubble` decides the band).
   */
  canDelete: boolean;
  /**
   * Author == current user. Picks the redaction path: own messages redact by
   * event id (`redactMessage`); others' messages redact by room+event id
   * (`redactEvent`), which surfaces a clean permission error on rejection.
   */
  isOwn: boolean;
  onEdit?: (event: EventDTO) => void;
  /**
   * Fired when the inline delete confirmation opens/closes. `MessageBubble`
   * uses it to pin the toolbar visible while confirming — otherwise the confirm
   * renders inside the hover/focus-hidden toolbar after the ⋯ menu closes.
   */
  onConfirmingDeleteChange?: (active: boolean) => void;
}

/**
 * The per-message hover toolbar: quick reactions, a "more reactions" picker, and
 * (for own messages) a ⋯ menu with Edit / Delete. Delete uses an inline confirm
 * that stays put and disables while the redaction is in flight, so a message
 * can't be deleted twice. Rendered inside a hover/focus-revealed container by
 * `MessageBubble`.
 */
export function MessageActions({
  event,
  canEdit,
  canDelete,
  isOwn,
  onEdit,
  onConfirmingDeleteChange,
}: MessageActionsProps) {
  const add = useAddReaction();
  const remove = useRemoveReaction();
  const redactMine = useRedactMessage();
  const redactOther = useRedactEvent();
  // Reacting is a TOGGLE: if I've already reacted with this emoji, a second click removes it —
  // re-adding the same key 400s (M_DUPLICATE_ANNOTATION), and toggling is what users expect.
  function toggleReaction(emoji: string) {
    const mine = event.reactions.some((r) => r.emoji === emoji && r.reactedByMe);
    if (mine) remove.mutate({ roomId: event.roomId, eventId: event.id, emoji });
    else add.mutate({ roomId: event.roomId, eventId: event.id, emoji });
  }
  // Own messages redact by event id; others' (moderator action) by room+event.
  const deleting = isOwn ? redactMine.isPending : redactOther.isPending;
  function confirmDelete() {
    if (isOwn) redactMine.mutate({ roomId: event.roomId, eventId: event.id, reason: null });
    else redactOther.mutate({ roomId: event.roomId, eventId: event.id, reason: null });
  }
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);

  // Tell the parent to pin the toolbar while confirming, and move focus to the
  // confirm button (the ⋯ menu suppresses focus-return, so otherwise focus and
  // visibility would be lost when the portal menu closes).
  useEffect(() => {
    onConfirmingDeleteChange?.(confirmingDelete);
    if (confirmingDelete) confirmRef.current?.focus();
  }, [confirmingDelete, onConfirmingDeleteChange]);
  // Copy is offered for any text message (yours or not).
  const canCopy = event.content.kind === "text";

  // Emojis with an in-flight add for THIS message. Disable the matching quick
  // button (and the whole picker while any add is pending) so rapid clicks can't
  // fire duplicate add mutations before the local echo / relation lands — the
  // data-layer dup guard can't see a still-pending reaction yet.
  const pendingAddEmojis = new Set(
    useMutationState({
      filters: { mutationKey: ["reaction", "add"], status: "pending" },
      select: (m) => m.state.variables as { eventId?: string; emoji?: string } | undefined,
    })
      .filter((v) => v?.eventId === event.id)
      .map((v) => v?.emoji),
  );
  const anyAddPending = pendingAddEmojis.size > 0;

  if (confirmingDelete) {
    return (
      <div className="flex items-center gap-1 rounded-md bg-surface px-1.5 py-1 shadow-elevated">
        <InlineConfirm
          question={isOwn ? "Delete message?" : "Delete this message?"}
          confirmLabel="Delete"
          busyLabel="Deleting…"
          busy={deleting}
          onConfirm={confirmDelete}
          onCancel={() => {
            setConfirmingDelete(false);
          }}
          confirmRef={confirmRef}
        />
      </div>
    );
  }

  return (
    // Dossier toolbar (demo 07 .msg-tools): elevated surface (smooth shadow +
    // hairline ring, no border), 2px padding, 1px gaps. The lift/reveal
    // transition lives on the wrapper in MessageBubble.
    <div className="flex items-center gap-px rounded-md bg-surface p-0.5 shadow-elevated">
      {QUICK_REACTIONS.map((emoji) => (
        <button
          key={emoji}
          type="button"
          aria-label={`React with ${emoji}`}
          disabled={pendingAddEmojis.has(emoji)}
          className="rounded p-1 text-base leading-none transition-[background-color,transform] duration-fast hover:bg-surface-muted active:scale-[0.94] disabled:opacity-50"
          onClick={() => {
            toggleReaction(emoji);
          }}
        >
          {emoji}
        </button>
      ))}
      <ReactionPicker
        disabled={anyAddPending}
        onSelect={(emoji) => {
          toggleReaction(emoji);
        }}
      />
      {(canCopy || canEdit || canDelete) && (
        // suppressCloseAutoFocus: returning focus to the trigger would re-pin
        // this hover/focus-revealed toolbar via focus-within. The delete path
        // moves focus to its confirm button itself (see the effect above).
        // Modality-aware focus return is tracked for the M3 a11y pass.
        <ActionMenu
          label="More actions"
          suppressCloseAutoFocus
          triggerClassName="flex shrink-0 items-center rounded p-1 text-fg-muted transition-[background-color,transform] duration-fast hover:bg-surface-muted active:scale-[0.94]"
        >
          {canCopy && (
            <ActionMenuItem
              onSelect={() => {
                if (event.content.kind === "text") {
                  void navigator.clipboard.writeText(event.content.plain);
                }
              }}
            >
              Copy text
            </ActionMenuItem>
          )}
          {canEdit && (
            <ActionMenuItem
              onSelect={() => {
                onEdit?.(event);
              }}
            >
              Edit
            </ActionMenuItem>
          )}
          {canDelete && (
            <ActionMenuItem
              danger
              onSelect={() => {
                setConfirmingDelete(true);
              }}
            >
              Delete
            </ActionMenuItem>
          )}
        </ActionMenu>
      )}
    </div>
  );
}
