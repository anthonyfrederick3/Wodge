import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useSendMessage } from "../../hooks/timeline/useSendMessage";
import { useEditMessage } from "../../hooks/timeline/useEditMessage";
import { useSendTyping } from "../../hooks/timeline/useTyping";
import { usePrivacySettings } from "../../hooks/usePrivacySettings";
import { useLoadingSignal } from "../../hooks/useLoadingSignal";
import { Button, SpinnerIcon } from "../primitives/Button";
import { InlineError } from "../primitives/InlineError";

interface ComposerProps {
  roomId: string;
  /** When set, the composer edits this message instead of sending a new one. */
  editing?: { eventId: string; initialText: string } | null;
  /** Called when the user finishes or abandons an edit (success, Cancel, Esc). */
  onCancelEdit?: () => void;
}

/**
 * Outbound typing throttle: the first keystroke fires `setTyping(true)`
 * immediately, then at most one re-send per 4s while typing continues (the
 * server holds a notice 20–30s; 4s is the client's network budget).
 */
const TYPING_RESEND_MS = 4000;
/** How long the sent check stays on the send button (dossier demo 06). */
const SENT_FLASH_MS = 1400;

/**
 * Plain-text composer. Enter to send; Shift+Enter (or any other modifier)
 * inserts a newline. Multi-line input grows the textarea up to a few lines.
 *
 * In **edit mode** (`editing` set) the draft is prefilled with the message's
 * text, the action becomes "Save" (via `editMessage`), a Cancel affordance and
 * Escape abandon the edit, and a successful save exits edit mode. MVP scope is
 * text-only per the spec. Failures surface inline so the draft isn't lost.
 *
 * While the draft is non-empty the composer publishes typing notices (Matrix
 * has no new-vs-edit distinction, so edits broadcast too), gated by the
 * "Broadcast typing indicators" privacy setting; it always sends `false` on
 * send, on clearing the draft, on blur with an empty draft, and best-effort on
 * unmount.
 */
export function Composer({ roomId, editing = null, onCancelEdit }: ComposerProps) {
  const [draft, setDraft] = useState("");
  const send = useSendMessage(roomId);
  const edit = useEditMessage();
  const sendTyping = useSendTyping(roomId);
  const { broadcastTyping } = usePrivacySettings();
  const isEditing = editing !== null;
  const pending = send.isPending || edit.isPending;
  const canSubmit = draft.trim().length > 0 && !pending;

  // True while the server believes we're typing — we owe it a `false`.
  const typingSentRef = useRef(false);
  const lastTypingSentAtRef = useRef(0);
  // `mutate` is stable, but capture it per render so the unmount cleanup never
  // calls into a stale mutation object.
  const sendTypingRef = useRef(sendTyping.mutate);
  sendTypingRef.current = sendTyping.mutate;

  const stopTyping = (): void => {
    if (typingSentRef.current) {
      typingSentRef.current = false;
      sendTypingRef.current(false);
    }
  };

  function onDraftChanged(value: string): void {
    setDraft(value);
    if (!broadcastTyping) return; // privacy off → never publish
    if (value.length > 0) {
      const now = Date.now();
      if (!typingSentRef.current || now - lastTypingSentAtRef.current >= TYPING_RESEND_MS) {
        typingSentRef.current = true;
        lastTypingSentAtRef.current = now;
        sendTypingRef.current(true);
      }
    } else {
      stopTyping();
    }
  }

  // Best-effort: an outstanding typing notice is cleared on unmount (room
  // switch / logout) so we don't haunt the room for a server-timeout.
  useEffect(() => {
    return () => {
      if (typingSentRef.current) {
        typingSentRef.current = false;
        sendTypingRef.current(false);
      }
    };
  }, []);

  // ── Send morph (dossier demo 06): after a successful send the button swaps
  // to a drawn check for ~1.4s, then back to idle. Failure never shows it.
  const [justSent, setJustSent] = useState(false);
  const justSentTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    return () => {
      clearTimeout(justSentTimerRef.current);
    };
  }, []);

  // Prefill when an edit session starts (or the target changes). `editing` is
  // held in the parent's state, so this fires once per edit session, not on
  // every keystroke.
  useEffect(() => {
    if (editing) setDraft(editing.initialText);
  }, [editing]);

  function cancelEdit() {
    setDraft("");
    stopTyping();
    onCancelEdit?.();
  }

  function submit() {
    if (!canSubmit) return;
    stopTyping();
    const content = { kind: "text" as const, plain: draft };
    if (editing) {
      edit.mutate(
        { roomId, eventId: editing.eventId, content },
        {
          onSuccess: () => {
            setDraft("");
            onCancelEdit?.();
          },
        },
      );
    } else {
      send.mutate(
        { content },
        {
          onSuccess: () => {
            setDraft("");
            setJustSent(true);
            clearTimeout(justSentTimerRef.current);
            justSentTimerRef.current = window.setTimeout(() => {
              setJustSent(false);
            }, SENT_FLASH_MS);
          },
        },
      );
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Escape" && isEditing) {
      e.preventDefault();
      cancelEdit();
      return;
    }
    if (e.key !== "Enter") return;
    // Plain Enter submits. Any modifier (Shift / Ctrl / Cmd / Alt) lets the
    // textarea handle it as a newline normally.
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    submit();
  }

  const active = isEditing ? edit : send;

  return (
    <form
      className="flex flex-col gap-2 border-t border-border px-4 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {isEditing && (
        <p className="text-xs font-medium text-fg-muted" aria-live="polite">
          Editing message
        </p>
      )}
      <label htmlFor="composer-input" className="sr-only">
        Message
      </label>
      <textarea
        id="composer-input"
        className="min-h-10 max-h-40 resize-y rounded-md border border-border bg-bg px-3 py-2 text-sm placeholder:text-fg-muted focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
        placeholder="Type a message…"
        rows={1}
        value={draft}
        onChange={(e) => {
          onDraftChanged(e.target.value);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          // Blurring with an empty draft is "not typing anymore"; a surviving
          // draft keeps the notice (the user may come right back).
          if (draft.length === 0) stopTyping();
        }}
        disabled={pending}
      />
      <div className="flex items-center justify-between gap-3">
        {active.isError ? (
          <InlineError>
            {isEditing ? "Edit" : "Send"} failed: {active.error.message}
          </InlineError>
        ) : (
          <span className="text-xs text-fg-muted">
            Enter to {isEditing ? "save" : "send"}
            {isEditing ? " · Esc to cancel" : " · Shift+Enter for newline"}
          </span>
        )}
        <div className="flex items-center gap-2">
          {isEditing && (
            <Button type="button" variant="secondary" size="sm" onClick={cancelEdit}>
              Cancel
            </Button>
          )}
          {isEditing ? (
            <Button
              type="submit"
              size="sm"
              disabled={!canSubmit}
              loading={pending}
              loadingLabel="Saving…"
            >
              Save
            </Button>
          ) : (
            <SendButton
              state={send.isPending ? "sending" : justSent ? "sent" : "idle"}
              disabled={!canSubmit}
            />
          )}
        </div>
      </div>
    </form>
  );
}

type SendState = "idle" | "sending" | "sent";

/**
 * The send button's three states (dossier demo 06) stacked in one grid cell —
 * the widest label sets the width, so the morph never shifts layout — with the
 * 2px blur-bridge crossfade. Button's LoadingSwap expresses only two states,
 * so the swap lives here with the same technique; Button stays untouched.
 * `sending` obeys the anti-flicker contract (demo 16): the layer appears only
 * once the send has lasted 500ms, then dwells >= 1s; `sent` draws its check
 * via a stroke-dashoffset transition.
 */
function SendButton({ state, disabled }: { state: SendState; disabled: boolean }) {
  const sendingShown = useLoadingSignal(state === "sending");
  // Show-delay window: a send already in flight still reads as idle. Min-dwell:
  // once "Sending…" has appeared it holds >= 1s, even if the send finishes
  // first — only then does the check take over.
  const shown = sendingShown ? "sending" : state === "sending" ? "idle" : state;
  const layerClasses = (on: boolean): string =>
    `col-start-1 row-start-1 inline-flex items-center justify-center gap-2 whitespace-nowrap transition-[opacity,filter] duration-200 ease-out ${
      on ? "opacity-100 blur-none" : "opacity-0 blur-[2px]"
    }`;
  return (
    <button
      type="submit"
      data-state={shown}
      disabled={disabled}
      aria-busy={state === "sending" || undefined}
      // Class recipe identical to Button (primary, sm) — press scale included.
      className={[
        "inline-flex h-8 items-center justify-center gap-2 rounded-md px-3 text-sm font-medium",
        "active:scale-[0.97]",
        "transition-[color,background-color,border-color,transform] duration-fast ease-out",
        "disabled:cursor-not-allowed disabled:opacity-60",
        "bg-primary text-primary-fg hover:bg-primary-hover disabled:hover:bg-primary",
      ].join(" ")}
    >
      <span className="grid place-items-center">
        <span aria-hidden={shown !== "idle"} className={layerClasses(shown === "idle")}>
          Send
        </span>
        <span aria-hidden={shown !== "sending"} className={layerClasses(shown === "sending")}>
          <SpinnerIcon />
          Sending…
        </span>
        <span aria-hidden={shown !== "sent"} className={layerClasses(shown === "sent")}>
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="size-3.5 shrink-0">
            <path
              d="M5 12.5l4.5 4.5L19 7.5"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={`[stroke-dasharray:24] transition-[stroke-dashoffset] duration-[250ms] ease-out [transition-delay:50ms] ${
                shown === "sent" ? "[stroke-dashoffset:0]" : "[stroke-dashoffset:24]"
              }`}
            />
          </svg>
          Sent
        </span>
      </span>
    </button>
  );
}
