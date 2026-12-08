import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ChevronRightIcon, KebabIcon } from "../primitives/icons";

/** A category a channel can be moved into. */
export interface MoveTarget {
  id: string;
  name: string;
}

export interface ChannelRowMenuProps {
  /** The channel this menu acts on. */
  roomId: string;
  /** Real categories to offer, in display order (the catch-all is added below). */
  categories: MoveTarget[];
  /** Assign the channel into a category. */
  onAssign: (roomId: string, categoryId: string) => void;
  /** Move the channel back to the "Channels" catch-all. */
  onUnassign: (roomId: string) => void;
  /** When the store is read-only (a newer schema), the trigger is disabled. */
  disabled?: boolean;
}

// Kept visually identical to the shared `ActionMenu` (Radix content + item
// styling) so the row menu matches every other `⋮` menu in the app; the one
// thing `ActionMenu` doesn't express is a submenu, which the "Move to category"
// affordance needs, so this composes the Radix primitives directly.
const TRIGGER =
  "flex shrink-0 items-center rounded p-1 text-fg-muted transition-colors hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-50";
const CONTENT =
  "z-20 min-w-40 rounded-md bg-surface p-1 shadow-elevated [transform-origin:var(--radix-dropdown-menu-content-transform-origin)]";
const ITEM =
  "cursor-pointer rounded px-2 py-1 text-sm outline-none data-[disabled]:cursor-not-allowed data-[highlighted]:bg-surface-muted data-[disabled]:opacity-50";

/**
 * The per-channel-row `⋮` overflow menu. Its sole action is a keyboard-operable
 * "Move to category ▸" submenu listing every category plus a "Channels" entry
 * for the catch-all: choosing a category assigns the channel into it, choosing
 * "Channels" unassigns it. This is the keyboard user's cross-category path —
 * dnd handles the pointer path, but a keyboard user can't drag a row across
 * categories, so the same move lives here as an ordinary menu.
 */
export function ChannelRowMenu({
  roomId,
  categories,
  onAssign,
  onUnassign,
  disabled = false,
}: ChannelRowMenuProps) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label="Move to category" disabled={disabled} className={TRIGGER}>
          <KebabIcon />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={4} className={CONTENT}>
          <DropdownMenu.Sub>
            <DropdownMenu.SubTrigger className={`${ITEM} flex items-center justify-between gap-4`}>
              <span>Move to category</span>
              <ChevronRightIcon aria-hidden="true" />
            </DropdownMenu.SubTrigger>
            <DropdownMenu.Portal>
              <DropdownMenu.SubContent className={CONTENT} sideOffset={2} alignOffset={-4}>
                {categories.map((category) => (
                  <DropdownMenu.Item
                    key={category.id}
                    className={ITEM}
                    onSelect={() => {
                      onAssign(roomId, category.id);
                    }}
                  >
                    {category.name}
                  </DropdownMenu.Item>
                ))}
                {categories.length > 0 && (
                  <DropdownMenu.Separator className="my-1 h-px bg-border" />
                )}
                <DropdownMenu.Item
                  className={ITEM}
                  onSelect={() => {
                    onUnassign(roomId);
                  }}
                >
                  Channels
                </DropdownMenu.Item>
              </DropdownMenu.SubContent>
            </DropdownMenu.Portal>
          </DropdownMenu.Sub>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
