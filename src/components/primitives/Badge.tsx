import type { ReactNode } from "react";

/** A small uppercase chip used for room tags (Space, E2EE, …). */
export function Badge({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className="rounded-sm bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-fg-muted"
    >
      {children}
    </span>
  );
}
