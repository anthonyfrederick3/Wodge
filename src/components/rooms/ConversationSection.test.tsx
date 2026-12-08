import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ConversationSection } from "./ConversationSection";

describe("ConversationSection", () => {
  it("renders its children when expanded", () => {
    render(
      <ConversationSection title="Rooms">
        <button>general</button>
      </ConversationSection>,
    );
    expect(screen.getByRole("button", { name: /general/i })).toBeInTheDocument();
  });

  it("shows no collapse chevron unless onToggleCollapse is given", () => {
    render(
      <ConversationSection title="Rooms">
        <div>body</div>
      </ConversationSection>,
    );
    expect(screen.queryByRole("button", { name: /collapse|expand/i })).toBeNull();
  });

  it("hides its children when collapsed and flips the chevron's label + state", () => {
    const { rerender } = render(
      <ConversationSection title="Rooms" onToggleCollapse={vi.fn()}>
        <button>general</button>
      </ConversationSection>,
    );
    // Expanded: children visible, chevron offers "Collapse", aria-expanded true.
    const collapse = screen.getByRole("button", { name: /collapse rooms/i });
    expect(collapse).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /general/i })).toBeInTheDocument();

    rerender(
      <ConversationSection title="Rooms" collapsed onToggleCollapse={vi.fn()}>
        <button>general</button>
      </ConversationSection>,
    );
    // Collapsed: children gone, chevron offers "Expand", aria-expanded false.
    const expand = screen.getByRole("button", { name: /expand rooms/i });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /general/i })).toBeNull();
  });

  it("calls onToggleCollapse when the chevron is clicked", async () => {
    const user = userEvent.setup();
    const onToggleCollapse = vi.fn();
    render(
      <ConversationSection title="Direct messages" onToggleCollapse={onToggleCollapse}>
        <div>body</div>
      </ConversationSection>,
    );
    await user.click(screen.getByRole("button", { name: /collapse direct messages/i }));
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);
  });
});
