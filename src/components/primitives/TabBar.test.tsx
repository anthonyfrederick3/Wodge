import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { TabBar } from "./TabBar";

const TABS = [
  { id: "create" as const, label: "Create" },
  { id: "join" as const, label: "Join" },
];

describe("TabBar", () => {
  it("renders one button per tab with aria-pressed on the active one", () => {
    render(<TabBar tabs={TABS} active="create" onSelect={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Create" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Join" })).toHaveAttribute("aria-pressed", "false");
  });

  it("fires onSelect with the clicked tab's id", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<TabBar tabs={TABS} active="create" onSelect={onSelect} />);
    await user.click(screen.getByRole("button", { name: "Join" }));
    expect(onSelect).toHaveBeenCalledWith("join");
  });

  it("renders the sliding pill and measures the active tab without crashing", () => {
    // jsdom has no layout (offsetLeft/offsetWidth are 0) — this pins that the
    // pill element exists and the measurement path runs; visual correctness is
    // verified in a browser.
    const { container } = render(<TabBar tabs={TABS} active="join" onSelect={vi.fn()} />);
    const pill = container.querySelector('span[aria-hidden="true"]');
    expect(pill).not.toBeNull();
    expect(pill).toHaveClass("absolute");
    expect(pill).toHaveStyle({ transform: "translateX(0px)" });
  });

  it("marks nothing pressed and hides the pill when active is null", () => {
    // How a control reports a stored value that is none of the offered options
    // — without rounding it into one and claiming a setting the source doesn't
    // hold.
    const { container } = render(<TabBar tabs={TABS} active={null} onSelect={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Create" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Join" })).toHaveAttribute("aria-pressed", "false");
    expect(container.querySelector('span[aria-hidden="true"]')).toHaveStyle({
      visibility: "hidden",
    });
  });

  it("re-measures when the tab set changes, not only when active does", () => {
    // A caller whose options vary with the viewer's permissions can drop the
    // tab the pill is sitting on while `active` stays put. Measuring on `active`
    // alone left the pill under a button that no longer exists.
    const THREE = [...TABS, { id: "browse" as const, label: "Browse" }];
    const { container, rerender } = render(
      <TabBar tabs={THREE} active="browse" onSelect={vi.fn()} />,
    );
    const pill = container.querySelector('span[aria-hidden="true"]');
    expect(pill).not.toHaveStyle({ visibility: "hidden" });

    rerender(<TabBar tabs={TABS} active="browse" onSelect={vi.fn()} />);

    expect(container.querySelector('span[aria-hidden="true"]')).toHaveStyle({
      visibility: "hidden",
    });
  });

  it("re-measures on window resize without crashing", () => {
    render(<TabBar tabs={TABS} active="create" onSelect={vi.fn()} />);
    // rAF is not stubbed; just assert the listener path survives a resize.
    window.dispatchEvent(new Event("resize"));
  });
});
