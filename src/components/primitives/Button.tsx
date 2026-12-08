import type { ButtonHTMLAttributes, ReactNode } from "react";
import { useLoadingSignal } from "../../hooks/useLoadingSignal";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /**
   * Swap the label for a spinner + `loadingLabel` (default: the children) with
   * zero layout shift (dossier demo 06): both labels live in one grid cell and
   * crossfade via opacity + a 2px blur-bridge, so the button never changes
   * width. The button is disabled and `aria-busy` while loading.
   */
  loading?: boolean;
  /** Label shown next to the spinner while `loading` (defaults to children). */
  loadingLabel?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: "bg-primary text-primary-fg hover:bg-primary-hover disabled:hover:bg-primary",
  secondary:
    "bg-surface text-fg border border-border hover:bg-surface-muted disabled:hover:bg-surface",
  ghost: "bg-transparent text-fg hover:bg-surface-muted disabled:hover:bg-transparent",
  danger: "bg-danger text-primary-fg hover:opacity-90 disabled:hover:opacity-100",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: "h-8 px-3 text-sm",
  md: "h-10 px-4 text-base",
  lg: "h-12 px-5 text-base",
};

/** Shared label-layer styling for the reserved-width loading stack. */
const LAYER_CLASSES =
  "col-start-1 row-start-1 inline-flex items-center justify-center gap-2 whitespace-nowrap transition-[opacity,filter] duration-200 ease-out";

/**
 * The arc spinner (dossier demo 06 `.send-btn .arc`): a circle drawn as a
 * 30/60 dash pattern rotating once per 0.8s. Exported so non-Button loading
 * swaps (menu items, status lines) share the same signal.
 */
export function SpinnerIcon({ className = "" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`size-3.5 shrink-0 animate-spin-arc ${className}`}
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeDasharray="30 60"
      />
    </svg>
  );
}

/**
 * Reserved-width label swap (dossier demo 06): both states stacked in one grid
 * cell, crossfading opacity + a 2px blur-bridge — the widest label sets the
 * width, so toggling `loading` never shifts layout. The hidden layer is
 * `aria-hidden`, keeping the accessible name in sync with the visible state.
 * The swap itself obeys the anti-flicker contract (demo 16): the spinner
 * appears only once loading has lasted 500ms, then dwells >= 1s.
 */
export function LoadingSwap({
  loading,
  loadingLabel,
  children,
}: {
  loading: boolean;
  loadingLabel?: ReactNode;
  children: ReactNode;
}) {
  const shown = useLoadingSignal(loading);
  return (
    <span className="grid place-items-center">
      <span
        aria-hidden={shown}
        className={`${LAYER_CLASSES} ${shown ? "opacity-0 blur-[2px]" : "opacity-100 blur-none"}`}
      >
        {children}
      </span>
      <span
        aria-hidden={!shown}
        className={`${LAYER_CLASSES} ${shown ? "opacity-100 blur-none" : "opacity-0 blur-[2px]"}`}
      >
        <SpinnerIcon />
        {loadingLabel ?? children}
      </span>
    </span>
  );
}

/**
 * Primary interactive button primitive. Wraps `<button>` with the design
 * system's color tokens and sizing rules.
 *
 * Accessibility:
 * - Touch target is at least 32px (`sm`) but defaults to 40px (`md`),
 *   reaching the 44pt mobile recommendation on `lg`.
 * - Disabled state visibly dims and disables hover affordances.
 * - Focus ring inherited from the global :focus-visible rule.
 *
 * Defaults to `type="button"` so a Button inside a `<form>` does not
 * accidentally submit. Callers that want submit pass `type="submit"`
 * explicitly.
 */
export function Button({
  variant = "primary",
  size = "md",
  loading = false,
  loadingLabel,
  className = "",
  type,
  disabled,
  children,
  ...rest
}: ButtonProps) {
  const classes = [
    "inline-flex items-center justify-center gap-2 rounded-md font-medium",
    // Press feel (dossier demo 06): scale(0.97) on :active; the transition
    // covers transform alongside the hover color fades.
    "active:scale-[0.97]",
    "transition-[color,background-color,border-color,transform] duration-fast ease-out",
    "disabled:cursor-not-allowed disabled:opacity-60",
    VARIANT_CLASSES[variant],
    SIZE_CLASSES[size],
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      type={type ?? "button"}
      className={classes}
      disabled={Boolean(disabled) || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      <LoadingSwap loading={loading} loadingLabel={loadingLabel}>
        {children}
      </LoadingSwap>
    </button>
  );
}
