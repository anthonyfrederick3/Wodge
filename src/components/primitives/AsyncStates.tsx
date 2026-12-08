import type { ReactNode } from "react";
import { useLoadingSignal } from "../../hooks/useLoadingSignal";

/**
 * The loading / error / empty / content ladder shared by async lists. Renders a
 * polite live region while loading, an `alert` on error (optionally appending
 * the query's message), an empty message, then `children` once populated.
 *
 * Loading obeys the anti-flicker contract (dossier demo 16): the line's slot
 * is reserved from frame 0 (via `invisible`, not a layout change); the label
 * only becomes visible — as shimmer text (dossier demo 02) — once loading has
 * lasted 500ms; and once shown it dwells at least 1s, so a load finishing at
 * 600ms doesn't flash the shimmer for a single beat.
 *
 * `className` is the base text/padding applied to the message lines so each host
 * keeps its own spacing (e.g. `"px-4 py-3 text-sm"` in the room view, `"text-sm"`
 * in the rail). The `text-fg-muted` / `text-danger` color is added per state.
 */
export function AsyncStates({
  isLoading,
  isError,
  errorMessage,
  isEmpty,
  loadingLabel,
  errorLabel,
  emptyLabel,
  className = "text-sm",
  children,
}: {
  isLoading: boolean;
  isError: boolean;
  errorMessage?: string | undefined;
  isEmpty: boolean;
  loadingLabel: string;
  errorLabel: string;
  emptyLabel: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const showSignal = useLoadingSignal(isLoading);

  if (isLoading || showSignal) {
    return (
      <p
        className={`${className} text-fg-muted ${showSignal ? "shimmer-text" : "invisible"}`}
        aria-live="polite"
      >
        {loadingLabel}
      </p>
    );
  }
  if (isError) {
    return (
      <p className={`${className} text-danger`} role="alert">
        {errorLabel}
        {errorMessage ? `: ${errorMessage}` : ""}
      </p>
    );
  }
  if (isEmpty) {
    return <p className={`${className} text-fg-muted`}>{emptyLabel}</p>;
  }
  return <>{children}</>;
}
