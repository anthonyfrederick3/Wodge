import type { ReactNode } from "react";

/**
 * A small inline error line (`role="alert"`) shown under a form field, list row,
 * or composer. Centralizes the repeated `text-xs text-danger` alert markup so
 * every inline failure reads the same.
 */
export function InlineError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-xs text-danger">
      {children}
    </p>
  );
}
