import type { ReactNode } from "react";
import { ChevronRightIcon, PlusIcon } from "../primitives/icons";

/**
 * A titled rail section (Direct messages, Rooms) with an optional "+" action and
 * an optional collapse toggle in its header — so the add affordance lives beside
 * the noun it creates, and each section can be folded away. Used on Home, where
 * DMs and Channels render together instead of behind a tab. The section is an
 * `aria-label`'d landmark and each control carries its own accessible name.
 *
 * When collapsible, the chevron + title are ONE disclosure button (a click
 * toggles), matching {@link CategorySection}: the chevron sits to the LEFT of the
 * title and points right when collapsed, down when expanded; the "+" stays on the
 * right. (Category sections add drag on that button; DMs/Rooms don't reorder, so
 * this one is click-only.)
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
      <div className="flex items-center justify-between gap-1 px-1">
        {onToggleCollapse !== undefined ? (
          <h2 className="min-w-0 flex-1">
            <button
              type="button"
              aria-expanded={!collapsed}
              onClick={onToggleCollapse}
              className="flex w-full items-center gap-1 rounded px-0.5 py-0.5 text-left text-xs font-semibold uppercase tracking-wide text-fg-muted transition-colors hover:text-fg"
            >
              <ChevronRightIcon
                aria-hidden
                className={`h-3 w-3 shrink-0 transition-transform ${collapsed ? "" : "rotate-90"}`}
              />
              <span className="truncate">{title}</span>
            </button>
          </h2>
        ) : (
          <h2 className="min-w-0 flex-1 px-0.5 text-xs font-semibold uppercase tracking-wide text-fg-muted">
            {title}
          </h2>
        )}
        {actionLabel !== undefined && onAction !== undefined && (
          <button
            type="button"
            aria-label={actionLabel}
            aria-haspopup="dialog"
            onClick={onAction}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
          >
            <PlusIcon className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {!collapsed && children}
    </section>
  );
}
