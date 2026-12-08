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

  it("hides its children when collapsed and flips the disclosure button's aria-expanded", () => {
    const { rerender } = render(
      <ConversationSection title="Rooms" onToggleCollapse={vi.fn()}>
        <button>general</button>
      </ConversationSection>,
    );
    // Expanded: children visible; the chevron+title is one disclosure button
    // (named by the title), aria-expanded true.
    expect(screen.getByRole("button", { name: "Rooms", expanded: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /general/i })).toBeInTheDocument();

    rerender(
      <ConversationSection title="Rooms" collapsed onToggleCollapse={vi.fn()}>
        <button>general</button>
      </ConversationSection>,
    );
    // Collapsed: children gone; aria-expanded false.
    expect(screen.getByRole("button", { name: "Rooms", expanded: false })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /general/i })).toBeNull();
  });

  it("calls onToggleCollapse when the title disclosure button is clicked", async () => {
    const user = userEvent.setup();
    const onToggleCollapse = vi.fn();
    render(
      <ConversationSection title="Direct messages" onToggleCollapse={onToggleCollapse}>
        <div>body</div>
      </ConversationSection>,
    );
    await user.click(screen.getByRole("button", { name: "Direct messages", expanded: true }));
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);
  });
});
