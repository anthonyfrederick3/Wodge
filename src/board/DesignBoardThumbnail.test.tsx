import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import type { BoardSummary } from "@board-kit/contracts";
import { DesignBoardThumbnail } from "./DesignBoardThumbnail";

const DESIGN_BOARD: BoardSummary = {
  boardId: "b1",
  scopeId: "!room:hs",
  kind: "design",
  lifecycle: "active",
  title: "Wireframes",
  createdBy: "@alice:hs",
  createdAt: 1,
  updatedAt: 1,
};

describe("DesignBoardThumbnail", () => {
  it("renders a labelled design-board tile — distinct from a missing preview", () => {
    render(<DesignBoardThumbnail board={DESIGN_BOARD} />);
    // The tile is named so a screen reader tells a design board apart from a jam
    // board whose preview is simply absent (which shares the empty placeholder).
    expect(screen.getByRole("img", { name: /wireframes.*design board/i })).toBeInTheDocument();
    // And it carries a visible label rather than being an empty frame.
    expect(screen.getByText(/design board/i)).toBeInTheDocument();
  });
});
