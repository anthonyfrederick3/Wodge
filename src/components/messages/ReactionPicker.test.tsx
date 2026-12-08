import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReactionPicker } from "./ReactionPicker";

vi.mock("../primitives/EmojiPicker", () => ({
  EmojiPicker: ({ onSelect }: { onSelect: (e: string) => void }) => (
    <button
      onClick={() => {
        onSelect("🎉");
      }}
    >
      pick
    </button>
  ),
}));

describe("ReactionPicker", () => {
  it("opens the picker and forwards the selected emoji", async () => {
    const onSelect = vi.fn();
    render(<ReactionPicker onSelect={onSelect} />);
    await userEvent.click(screen.getByRole("button", { name: /more reactions/i }));
    await userEvent.click(screen.getByText("pick"));
    expect(onSelect).toHaveBeenCalledWith("🎉");
  });

  it("returns focus to the trigger after selecting", async () => {
    render(<ReactionPicker onSelect={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: /more reactions/i });
    await userEvent.click(trigger);
    await userEvent.click(screen.getByText("pick"));
    expect(trigger).toHaveFocus();
  });

  it("dismisses on Escape and returns focus to the trigger", async () => {
    render(<ReactionPicker onSelect={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: /more reactions/i });
    await userEvent.click(trigger);
    expect(screen.getByText("pick")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByText("pick")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("dismisses on an outside pointer press", async () => {
    render(
      <div>
        <ReactionPicker onSelect={vi.fn()} />
        <button>outside</button>
      </div>,
    );
    await userEvent.click(screen.getByRole("button", { name: /more reactions/i }));
    expect(screen.getByText("pick")).toBeInTheDocument();
    await userEvent.click(screen.getByText("outside"));
    expect(screen.queryByText("pick")).toBeNull();
  });

  it("reflects open state via aria-expanded", async () => {
    render(<ReactionPicker onSelect={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: /more reactions/i });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("does not open when disabled", async () => {
    render(<ReactionPicker onSelect={vi.fn()} disabled />);
    const trigger = screen.getByRole("button", { name: /more reactions/i });
    expect(trigger).toBeDisabled();
    await userEvent.click(trigger);
    expect(screen.queryByText("pick")).toBeNull();
  });
});
