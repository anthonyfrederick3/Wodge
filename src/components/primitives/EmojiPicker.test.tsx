import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { EmojiPicker } from "./EmojiPicker";

// Mock frimousse so tests don't load the emoji dataset. Typed props (no `any`).
vi.mock("frimousse", () => ({
  EmojiPicker: {
    Root: ({
      children,
      onEmojiSelect,
    }: {
      children?: ReactNode;
      onEmojiSelect: (e: { emoji: string }) => void;
    }) => (
      <div>
        <button
          onClick={() => {
            onEmojiSelect({ emoji: "👍" });
          }}
        >
          pick-thumbs-up
        </button>
        {children}
      </div>
    ),
    Search: () => <input aria-label="Search emojis" />,
    Viewport: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    List: () => <div />,
    Loading: () => <span>Loading…</span>,
    Empty: () => <span>No emoji</span>,
  },
}));

describe("EmojiPicker", () => {
  it("calls onSelect with the chosen emoji", async () => {
    const onSelect = vi.fn();
    render(<EmojiPicker onSelect={onSelect} />);
    await userEvent.click(screen.getByText("pick-thumbs-up"));
    expect(onSelect).toHaveBeenCalledWith("👍");
  });
});
