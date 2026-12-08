import { EmojiPicker as Frimousse } from "frimousse";

interface EmojiPickerProps {
  onSelect: (emoji: string) => void;
}

/**
 * The single boundary around the `frimousse` emoji picker. Styled with our
 * Tailwind tokens. Emoji data is fetched from same-origin self-hosted files
 * (`/emojibase/<locale>/<file>.json`) so nothing hits a CDN under our CSP —
 * frimousse otherwise defaults to jsDelivr. This boundary is the future
 * extension point for custom emoji / stickers and a composer emoji button.
 *
 * frimousse is headless: the list rows and emoji buttons render unstyled unless
 * supplied via `List.components`, so we give every emoji a uniform `size-8`
 * cell and set `columns` to fill the picker's width (8 × 2rem + row padding ≈
 * the `w-[17rem]` content box) — otherwise the grid only occupies part of it.
 */
export function EmojiPicker({ onSelect }: EmojiPickerProps) {
  return (
    <Frimousse.Root
      emojibaseUrl="/emojibase"
      columns={8}
      onEmojiSelect={(e) => {
        onSelect(e.emoji);
      }}
      className="flex h-80 w-[17rem] flex-col rounded-lg border border-border bg-surface"
    >
      <Frimousse.Search
        className="m-2 rounded-md border border-border bg-bg px-3 py-2 text-sm focus:border-primary focus:outline-none"
        placeholder="Search emojis"
      />
      <Frimousse.Viewport className="relative flex-1 overflow-y-auto">
        <Frimousse.Loading className="p-3 text-sm text-fg-muted">Loading…</Frimousse.Loading>
        <Frimousse.Empty className="p-3 text-sm text-fg-muted">No emoji found.</Frimousse.Empty>
        <Frimousse.List
          className="select-none pb-1.5"
          components={{
            CategoryHeader: ({ category, ...props }) => (
              <div
                className="bg-surface px-2 pb-1 pt-2 text-xs font-medium text-fg-muted"
                {...props}
              >
                {category.label}
              </div>
            ),
            Row: ({ children, ...props }) => (
              <div className="px-1.5" {...props}>
                {children}
              </div>
            ),
            Emoji: ({ emoji, ...props }) => (
              <button
                className="flex size-8 items-center justify-center rounded-md text-lg hover:bg-surface-muted data-[active]:bg-surface-muted"
                {...props}
              >
                {emoji.emoji}
              </button>
            ),
          }}
        />
      </Frimousse.Viewport>
    </Frimousse.Root>
  );
}
