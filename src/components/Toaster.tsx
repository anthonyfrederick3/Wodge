import { useEffect } from "react";
import { dismissToast, TOAST_EXIT_MS, useToasts, type Toast } from "../lib/toast";

/** How long a toast stays before auto-dismissing. */
const TOAST_TTL_MS = 6000;

/**
 * Renders the active toasts in a fixed bottom-right stack. Mounted once at the
 * app root; reads the module-level toast store, which the QueryClient's
 * MutationCache feeds on mutation errors.
 */
export function Toaster() {
  const toasts = useToasts();
  if (toasts.length === 0) return null;
  return (
    <div
      aria-live="assertive"
      className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} />
      ))}
    </div>
  );
}

function ToastItem({ toast }: { toast: Toast }) {
  useEffect(() => {
    const timer = setTimeout(() => {
      dismissToast(toast.id);
    }, TOAST_TTL_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [toast.id]);

  const isError = toast.kind === "error";
  // Dossier demo 08: shadow-elevated's hairline ring replaces the border; the
  // error tone swaps that ring to --color-danger-border (the arbitrary
  // box-shadow layer sorts after shadow-elevated in Tailwind's output, so it
  // wins) and shakes once after the slide-in settles.
  const tone = isError
    ? "bg-danger-bg text-danger shadow-elevated [box-shadow:var(--shadow-smooth-md),0_0_0_1px_var(--color-danger-border)] animate-toast-error"
    : "bg-surface text-fg shadow-elevated animate-toast-in";

  return (
    <div
      role="alert"
      style={{ transitionDuration: `${String(TOAST_EXIT_MS)}ms` }}
      className={`pointer-events-auto flex items-center gap-2 rounded-md px-3 py-2 text-sm transition-[opacity,transform] ease-out ${tone} ${
        toast.exiting ? "translate-x-3 opacity-0" : ""
      }`}
    >
      {isError ? (
        <span
          aria-hidden="true"
          className="grid size-4 shrink-0 place-items-center rounded-full bg-danger text-[0.7rem] leading-none font-bold text-white"
        >
          !
        </span>
      ) : null}
      <span className="min-w-0 flex-1">{toast.message}</span>
      <button
        type="button"
        aria-label="Dismiss notification"
        className="shrink-0 rounded px-1 leading-none hover:opacity-70"
        onClick={() => {
          dismissToast(toast.id);
        }}
      >
        ✕
      </button>
    </div>
  );
}
