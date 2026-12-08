import type { InputHTMLAttributes } from "react";

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  /** Marks the field visually + sets `aria-invalid`. */
  invalid?: boolean;
}

/**
 * Single-line text input primitive. Wraps `<input>` with the design system's
 * surface/border tokens, focus styling, and an `invalid` prop that drives the
 * red border + `aria-invalid` attribute together.
 *
 * The caller still owns the `<label>` — that lives one level up in
 * `FormField` (later chunk) or directly in the form for simple cases.
 */
export function Input({ invalid, className = "", type, ...rest }: InputProps) {
  const classes = [
    "w-full rounded-md border bg-surface text-fg",
    "px-3 py-2 text-base",
    "placeholder:text-fg-muted",
    "transition-colors",
    "disabled:cursor-not-allowed disabled:opacity-60",
    invalid ? "border-danger" : "border-border hover:border-border-strong",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <input
      type={type ?? "text"}
      aria-invalid={invalid ? "true" : undefined}
      className={classes}
      {...rest}
    />
  );
}
