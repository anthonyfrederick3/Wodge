import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { EmojiPicker } from "../primitives/EmojiPicker";
import { SmilePlusIcon } from "../primitives/icons";

interface ReactionPickerProps {
  onSelect: (emoji: string) => void;
  /** Disable the trigger (e.g. while an add for this message is in flight). */
  disabled?: boolean;
}

/**
 * "Add reaction" trigger that opens the EmojiPicker in a popover.
 *
 * Built on Radix Popover, which provides the behaviors the spec requires out of
 * the box: a top-layer `role="dialog"` surface, collision-aware placement
 * (flip + clamp to the viewport via `avoidCollisions` / `collisionPadding`),
 * focus moved into the picker on open and returned to the trigger on close, and
 * Escape / outside-pointer dismissal. The trigger reports `aria-expanded` /
 * `aria-haspopup` automatically.
 */
export function ReactionPicker({ onSelect, disabled = false }: ReactionPickerProps) {
  const [open, setOpen] = useState(false);

  return (
    <Popover.Root
      open={open && !disabled}
      onOpenChange={(next) => {
        if (!disabled) setOpen(next);
      }}
    >
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label="More reactions"
          disabled={disabled}
          className="flex items-center rounded p-1 text-base text-fg-muted transition-[background-color,transform] duration-fast hover:bg-surface-muted active:scale-[0.94] disabled:opacity-50"
        >
          <SmilePlusIcon />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="z-20 rounded-lg shadow-elevated outline-none duration-150 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 [transform-origin:var(--radix-popover-content-transform-origin)]"
        >
          <EmojiPicker
            onSelect={(emoji) => {
              onSelect(emoji);
              setOpen(false);
            }}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
