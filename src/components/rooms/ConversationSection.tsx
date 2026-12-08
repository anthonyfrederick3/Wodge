import type { ReactNode } from "react";

/**
 * A titled rail section (Direct messages, Rooms) with an optional "+" action and
 * an optional collapse toggle in its header — so the add affordance lives beside
 * the noun it creates, and each category can be folded away. Used on Home, where
 * DMs and Rooms render together instead of behind a tab. The section is an
 * `aria-label`'d landmark and each control carries its own accessible name, so
 * they read clearly on their own.
 *
 * Collapse is controlled (`collapsed` + `onToggleCollapse`) so the caller owns the
 * state — e.g. it can force sections open while filtering so matches stay visible.
 */
export function ConversationSection({
  title,
  actionLabel,
  onAction,
  collapsed = false,
  onToggleCollapse,
  children,
}: {
  title: string;
  /** Accessible name for the "+" action; omit (with `onAction`) for no action. */
  actionLabel?: string;
  onAction?: () => void;
  /** When true, the section body is hidden and the chevron points to "expand". */
  collapsed?: boolean;
  /** Provide to render the collapse chevron; omit for a non-collapsible section. */
  onToggleCollapse?: () => void;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-1">
      <div className="flex items-center justify-between px-1">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-fg-muted">{title}</h2>
        <div className="flex items-center gap-0.5">
          {onToggleCollapse !== undefined && (
            <button
              type="button"
              aria-label={`${collapsed ? "Expand" : "Collapse"} ${title}`}
              aria-expanded={!collapsed}
              onClick={onToggleCollapse}
              className="flex h-5 w-5 items-center justify-center rounded text-xs leading-none text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
            >
              {collapsed ? "⌄" : "⌃"}
            </button>
          )}
          {actionLabel !== undefined && onAction !== undefined && (
            <button
              type="button"
              aria-label={actionLabel}
              aria-haspopup="dialog"
              onClick={onAction}
              className="flex h-5 w-5 items-center justify-center rounded text-base leading-none text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
            >
              ＋
            </button>
          )}
        </div>
      </div>
      {!collapsed && children}
    </section>
  );
}
