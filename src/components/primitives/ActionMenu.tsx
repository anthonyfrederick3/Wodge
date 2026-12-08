import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type { ReactNode } from "react";
import { KebabIcon } from "./icons";

/** Default ⋯ trigger styling (icon button in a row). Header menus override it. */
const DEFAULT_TRIGGER =
  "flex shrink-0 items-center rounded p-1 text-fg-muted hover:bg-surface-muted";

/**
 * A `⋯` dropdown menu: Radix Root/Trigger/Portal/Content with the app's common
 * KebabIcon trigger and menu-content styling. Pass `ActionMenuItem`s as
 * children. The repeated message / member / room-actions menus all use this.
 */
export function ActionMenu({
  label,
  children,
  triggerClassName = DEFAULT_TRIGGER,
  suppressCloseAutoFocus = false,
}: {
  /** Accessible name for the trigger, e.g. "More actions". */
  label: string;
  children: ReactNode;
  triggerClassName?: string;
  /**
   * Suppress Radix's focus-return on close. Used where returning focus to the
   * trigger would re-pin a hover/focus-revealed toolbar (see MessageActions).
   */
  suppressCloseAutoFocus?: boolean;
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label={label} className={triggerClassName}>
          <KebabIcon />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          {...(suppressCloseAutoFocus
            ? {
                onCloseAutoFocus: (e: Event) => {
                  e.preventDefault();
                },
              }
            : {})}
          className="z-20 min-w-36 rounded-md bg-surface p-1 shadow-elevated duration-150 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 [transform-origin:var(--radix-dropdown-menu-content-transform-origin)]"
        >
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** A menu item. `danger` tints it for destructive actions (delete/kick/ban/leave). */
export function ActionMenuItem({
  children,
  onSelect,
  danger = false,
  disabled = false,
}: {
  children: ReactNode;
  onSelect: () => void;
  danger?: boolean;
  /** When true, the item is dimmed and Radix blocks its selection (e.g. while a
   * matching action is already in flight). */
  disabled?: boolean;
}) {
  return (
    <DropdownMenu.Item
      onSelect={onSelect}
      disabled={disabled}
      className={`cursor-pointer rounded px-2 py-1 text-sm outline-none data-[disabled]:cursor-not-allowed data-[highlighted]:bg-surface-muted data-[disabled]:opacity-50${
        danger ? " text-danger" : ""
      }`}
    >
      {children}
    </DropdownMenu.Item>
  );
}
