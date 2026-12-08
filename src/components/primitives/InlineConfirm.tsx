import type { Ref } from "react";
import { LoadingSwap } from "./Button";

/**
 * The compact two-step confirm used inside dense toolbars (message actions,
 * member actions): a question, a danger confirm button, and a cancel — all as
 * small `text-xs` buttons. The caller owns the wrapper element (popover border,
 * bare flex, …) and renders this as its children, so spacing/containers stay
 * per-site. While `busy`, the confirm button swaps to a spinner + `busyLabel`
 * via the shared reserved-width stack (dossier demo 06) — no width jump, and
 * the spinner signal matches every other loading button. Omit `busyLabel` to
 * keep `confirmLabel` next to the spinner. `confirmRef` lets the caller focus
 * the confirm button when the prompt opens.
 *
 * Header-level confirms that use full `Button` primitives (e.g. "Confirm leave")
 * intentionally stay on those primitives — this is for the dense inline case.
 */
export function InlineConfirm({
  question,
  confirmLabel,
  busyLabel,
  busy,
  onConfirm,
  onCancel,
  confirmRef,
}: {
  question: string;
  confirmLabel: string;
  busyLabel?: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  confirmRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <>
      <span className="text-xs text-fg-muted">{question}</span>
      <button
        ref={confirmRef}
        type="button"
        disabled={busy}
        aria-busy={busy || undefined}
        className="rounded px-2 py-0.5 text-xs font-medium text-danger hover:bg-surface-muted disabled:opacity-50"
        onClick={onConfirm}
      >
        <LoadingSwap loading={busy} loadingLabel={busyLabel}>
          {confirmLabel}
        </LoadingSwap>
      </button>
      <button
        type="button"
        disabled={busy}
        className="rounded px-2 py-0.5 text-xs text-fg-muted hover:bg-surface-muted disabled:opacity-50"
        onClick={onCancel}
      >
        Cancel
      </button>
    </>
  );
}
