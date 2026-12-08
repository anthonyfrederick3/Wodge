import { useEffect, useRef, useState } from "react";
import type { HTMLAttributes, ReactNode } from "react";
import { ActionMenu, ActionMenuItem } from "../primitives/ActionMenu";

export interface CategorySectionProps {
  /** Category id, or `"__uncategorized__"` for the catch-all. */
  id: string;
  title: string;
  /** When true, the section body is hidden and the chevron points to "expand". */
  collapsed: boolean;
  onToggleCollapse: () => void;
  /** Quick-add a channel into THIS category. */
  onAddChannel: () => void;
  /** Rename the category. Receives the finished name; absent on the catch-all. */
  onRename?: (name: string) => void;
  /** Delete the category; absent on the catch-all. */
  onDelete?: () => void;
  /** Keyboard reorder — swap with the previous sibling. */
  onMoveUp?: () => void;
  /** Keyboard reorder — swap with the next sibling. */
  onMoveDown?: () => void;
  /** Spread onto the header row; the dnd-kit sortable handle is wired in later. */
  dragHandleProps?: HTMLAttributes<HTMLElement>;
  children: ReactNode;
}

/**
 * One collapsible category on the org sidebar. Generalizes `ConversationSection`
 * — same landmark `<section>`, `<h2>` title, collapse chevron, and `＋` quick-add —
 * and adds a `⋮` overflow menu that renders only the actions whose handlers are
 * supplied. The catch-all ("__uncategorized__") passes no rename/delete/move
 * handlers, so its menu disappears entirely, leaving just the quick-add.
 *
 * Collapse is controlled by the caller (`collapsed` + `onToggleCollapse`) so it can
 * own the state (e.g. force sections open while filtering). Rename is
 * **self-contained**: choosing "Rename" swaps the title for an inline input and the
 * component reports only the finished string back through `onRename`.
 */
export function CategorySection({
  id,
  title,
  collapsed,
  onToggleCollapse,
  onAddChannel,
  onRename,
  onDelete,
  onMoveUp,
  onMoveDown,
  dragHandleProps,
  children,
}: CategorySectionProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const inputRef = useRef<HTMLInputElement>(null);
  // Once a rename settles (Enter, Escape, or blur), later focus-loss events must
  // not re-commit — the input unmounts on settle and would otherwise fire onBlur
  // a second time (or commit a value the user just cancelled).
  const settledRef = useRef(false);
  // Blur-to-commit is armed only after the open transition settles. The dropdown
  // that launched the rename returns focus asynchronously as it tears down, which
  // fires a phantom blur on the freshly-focused input; committing on that would
  // close the editor before the user typed a thing. We ignore blur until armed.
  const armedRef = useRef(false);

  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
    // Arm after the current task, once the menu's focus churn has flushed.
    const t = setTimeout(() => {
      inputRef.current?.focus();
      armedRef.current = true;
    }, 0);
    return () => {
      clearTimeout(t);
    };
  }, [editing]);

  function startRename() {
    setDraft(title);
    settledRef.current = false;
    armedRef.current = false;
    setEditing(true);
  }

  function commit() {
    if (settledRef.current) return;
    settledRef.current = true;
    setEditing(false);
    onRename?.(draft);
  }

  function cancel() {
    settledRef.current = true;
    setEditing(false);
  }

  const hasMenu =
    onRename !== undefined ||
    onDelete !== undefined ||
    onMoveUp !== undefined ||
    onMoveDown !== undefined;

  return (
    <section aria-label={title} data-category-id={id} className="flex flex-col gap-1">
      <div {...dragHandleProps} className="flex items-center justify-between px-1">
        {editing ? (
          <input
            ref={inputRef}
            aria-label={`Rename ${title}`}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancel();
              }
            }}
            onBlur={() => {
              if (armedRef.current) commit();
            }}
            className="min-w-0 flex-1 rounded bg-surface px-1 text-xs font-semibold uppercase tracking-wide text-fg outline-none ring-1 ring-accent"
          />
        ) : (
          <h2 className="text-xs font-semibold uppercase tracking-wide text-fg-muted">{title}</h2>
        )}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            aria-label={`${collapsed ? "Expand" : "Collapse"} ${title}`}
            aria-expanded={!collapsed}
            onClick={onToggleCollapse}
            className="flex h-5 w-5 items-center justify-center rounded text-xs leading-none text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
          >
            {collapsed ? "⌄" : "⌃"}
          </button>
          <button
            type="button"
            aria-label={`Add channel to ${title}`}
            aria-haspopup="dialog"
            onClick={onAddChannel}
            className="flex h-5 w-5 items-center justify-center rounded text-base leading-none text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
          >
            ＋
          </button>
          {hasMenu && (
            <ActionMenu
              label={`${title} actions`}
              triggerClassName="flex h-5 w-5 items-center justify-center rounded text-sm leading-none text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
              suppressCloseAutoFocus
            >
              {onRename !== undefined && (
                <ActionMenuItem onSelect={startRename}>Rename</ActionMenuItem>
              )}
              {onMoveUp !== undefined && (
                <ActionMenuItem onSelect={onMoveUp}>Move up</ActionMenuItem>
              )}
              {onMoveDown !== undefined && (
                <ActionMenuItem onSelect={onMoveDown}>Move down</ActionMenuItem>
              )}
              {onDelete !== undefined && (
                <ActionMenuItem danger onSelect={onDelete}>
                  Delete
                </ActionMenuItem>
              )}
            </ActionMenu>
          )}
        </div>
      </div>
      {!collapsed && children}
    </section>
  );
}
