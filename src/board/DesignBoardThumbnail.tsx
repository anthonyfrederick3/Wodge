import type { BoardSummary } from "@board-kit/contracts";
import { BoardIcon } from "../components/primitives/icons";

/** Matches board-kit's BoardThumbnail tile so the grid stays aligned. */
const SIZE = { width: 160, height: 90 };

/**
 * The tile for a DESIGN (Penpot) board.
 *
 * Design boards cannot produce a thumbnail — the design engine has no
 * `renderThumbnail` (see `OpenBoard`, "No capture on design boards"). So rather
 * than reuse the generic empty "no preview" placeholder (which reads as *capture
 * one* — the right cue for a jam/Excalidraw board that simply hasn't been
 * captured yet), a design board gets an intentional, labelled tile: a board icon
 * over a dashed frame, so at a glance it's obviously a design canvas, not a jam
 * board with a missing or broken preview.
 */
export function DesignBoardThumbnail({ board }: { board: BoardSummary }): React.JSX.Element {
  return (
    <div
      role="img"
      aria-label={`${board.title} — design board`}
      className="border border-dashed border-border-strong bg-surface-muted text-fg-muted"
      style={SIZE}
    >
      {/* The card forces this `[role="img"]` to `display: block` and 100% size
          (see `.bk-board-preview :is(img,[role="img"])` in boards.css), which
          outranks a Tailwind `flex` on this element and would drop the centering
          — so an inner layer that the override can't reach owns the flex, filling
          the tile and centering the mark in both the card and standalone. */}
      <div className="flex h-full w-full flex-col items-center justify-center gap-1.5">
        <BoardIcon aria-hidden className="h-8 w-8" />
        <span className="text-[10px] font-semibold uppercase tracking-wide">Design board</span>
      </div>
    </div>
  );
}
