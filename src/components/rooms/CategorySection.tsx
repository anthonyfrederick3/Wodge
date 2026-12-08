import { useEffect, useRef, useState } from "react";
import type { HTMLAttributes, ReactNode } from "react";
import { ActionMenu, ActionMenuItem } from "../primitives/ActionMenu";
import { ChevronRightIcon, PlusIcon } from "../primitives/icons";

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
  /** dnd-kit pointer listeners for the drag handle (the collapse/name button). */
  dragHandleProps?: HTMLAttributes<HTMLElement>;
  /** dnd-kit activator ref for the drag handle (the collapse/name button). */
  dragHandleRef?: (node: HTMLElement | null) => void;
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
  dragHandleRef,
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
      <div className="flex items-center justify-between gap-1 px-1">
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
          // Mattermost-style: the chevron + name is ONE control — a click toggles
          // collapse, a press-drag reorders the category. The drag handle lives on
          // this button (not the whole row), so the ＋/⋮ controls never fight it and
          // Enter can't hijack into a drag. Chevron points right collapsed, down open.
          <h2 className="min-w-0 flex-1">
            <button
              type="button"
              ref={dragHandleRef}
              {...dragHandleProps}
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
        )}
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-label={`Add channel to ${title}`}
            aria-haspopup="dialog"
            onClick={onAddChannel}
            className="flex h-5 w-5 items-center justify-center rounded text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
          >
            <PlusIcon className="h-3.5 w-3.5" />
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
