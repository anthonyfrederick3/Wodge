import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button";

const FOCUSABLE =
  'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** How long the exit animation runs before the portal unmounts (dossier 11). */
const EXIT_MS = 150;

/**
 * Modal dialog: a centered card on desktop, a full-screen sheet on mobile.
 * Portals to `document.body` so it overlays everything. Closes on Escape, on a
 * backdrop click, and via the header ✕. Traps Tab focus within the panel,
 * focuses the first field on open, and restores focus to the trigger on close.
 * Enter/exit run as fade + scale (dossier demo 11): when `open` flips false
 * the portal stays mounted ~150ms with the exit animation before unmounting.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  dismissible = true,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  /**
   * When false, the dialog can't be dismissed via Escape, backdrop click, or a
   * header ✕ — the content must provide its own way to proceed (e.g. a required
   * acknowledgment). Default true.
   */
  dismissible?: boolean;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Close-pending (dossier demo 11): the dialog is controlled, so when `open`
  // flips true→false the portal stays mounted for ~150ms with exit classes
  // before unmounting. Re-opening mid-exit cancels the timer and snaps back
  // to the enter state.
  const [closing, setClosing] = useState(false);
  const prevOpen = useRef(open);
  useEffect(() => {
    const was = prevOpen.current;
    prevOpen.current = open;
    if (open) {
      // Re-opened (possibly mid-exit): the cleanup already cancelled the
      // exit timer; snap straight back to the enter state.
      setClosing(false);
      return undefined;
    }
    if (!was) return undefined; // never opened — nothing to exit
    setClosing(true);
    const timer = setTimeout(() => {
      setClosing(false);
    }, EXIT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [open]);
  // Keep the latest onClose without re-running the open effect (which would
  // re-steal focus on every render while the dialog is open).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Ditto for `dismissible`, so toggling it doesn't re-run the focus effect.
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;

  useEffect(() => {
    if (!open) return undefined;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const focusables = panel ? [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)] : [];
    // Prefer the first input/textarea/select (a create form's first field) over
    // the header ✕, so the user can type immediately; fall back to the panel.
    const firstField = focusables.find((el) => /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
    (firstField ?? focusables.at(0) ?? panel)?.focus();
    // Lock background scroll while the modal is open.
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    function onKeyDown(e: KeyboardEvent): void {
      if (e.key === "Escape") {
        e.preventDefault();
        if (dismissibleRef.current) onCloseRef.current();
        return;
      }
      if (e.key !== "Tab" || !panel) return;
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const first = items.at(0);
      const last = items.at(-1);
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus();
    };
  }, [open]);

  if (!open && !closing) return null;

  return createPortal(
    // The backdrop closes on a direct click (target === currentTarget, so clicks
    // bubbling up from the panel don't count). It's a mouse convenience only —
    // keyboard users close via Escape (handled above) or the header ✕ — so the
    // static-element interaction lint doesn't apply here.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
    <div
      className={`fixed inset-0 z-50 flex items-stretch justify-center bg-black/32 sm:items-center sm:p-4 ${
        closing ? "animate-out fade-out-0" : "animate-in fade-in-0 duration-[180ms]"
      }`}
      onClick={(e) => {
        if (dismissible && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`flex w-full flex-col bg-surface shadow-overlay focus:outline-none sm:max-h-[85vh] sm:max-w-md sm:rounded-lg sm:border sm:border-border ${
          closing ? "animate-out fade-out-0 zoom-out-95" : "animate-dialog-in"
        }`}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <h2 id={titleId} className="text-sm font-semibold">
            {title}
          </h2>
          {dismissible && (
            <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">
              ✕
            </Button>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
