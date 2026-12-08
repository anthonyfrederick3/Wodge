import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { CategorySection, type CategorySectionProps } from "./CategorySection";

/** Render with sensible defaults; override per test. Returns the props (with the
 *  vi.fn() handlers) so callers can assert on them. */
function renderSection(overrides: Partial<CategorySectionProps> = {}) {
  const props: CategorySectionProps = {
    id: "cat1",
    title: "General",
    collapsed: false,
    onToggleCollapse: vi.fn(),
    onAddChannel: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    onMoveUp: vi.fn(),
    onMoveDown: vi.fn(),
    children: <button>general-channel</button>,
    ...overrides,
  };
  render(<CategorySection {...props} />);
  return props;
}

describe("CategorySection", () => {
  it("renders its title and children when expanded", () => {
    renderSection();
    expect(screen.getByRole("heading", { name: "General" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /general-channel/i })).toBeInTheDocument();
  });

  it("hides its children when collapsed", () => {
    renderSection({ collapsed: true });
    expect(screen.queryByRole("button", { name: /general-channel/i })).toBeNull();
  });

  it("toggles collapse from the title disclosure button (a click, not a drag)", async () => {
    const user = userEvent.setup();
    // The chevron+name is one disclosure button — named by the title, aria-expanded
    // reflecting the open state — that a plain click toggles (drag is press-and-move).
    const props = renderSection();
    await user.click(screen.getByRole("button", { name: "General", expanded: true }));
    expect(props.onToggleCollapse).toHaveBeenCalledTimes(1);
  });

  it("reflects the collapse state on the disclosure button's aria-expanded", () => {
    renderSection({ collapsed: true });
    expect(screen.getByRole("button", { name: "General", expanded: false })).toBeInTheDocument();
  });

  it("calls onAddChannel from the quick-add + action", async () => {
    const user = userEvent.setup();
    const props = renderSection();
    await user.click(screen.getByRole("button", { name: /add channel to general/i }));
    expect(props.onAddChannel).toHaveBeenCalledTimes(1);
  });

  it("invokes delete / move up / move down from the ⋮ menu", async () => {
    const user = userEvent.setup();
    const props = renderSection();

    await user.click(screen.getByRole("button", { name: /general actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /move up/i }));
    expect(props.onMoveUp).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: /general actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /move down/i }));
    expect(props.onMoveDown).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: /general actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /delete/i }));
    expect(props.onDelete).toHaveBeenCalledTimes(1);
  });

  it("renames inline: Rename swaps in an input that commits the new name on Enter", async () => {
    const user = userEvent.setup();
    const props = renderSection();

    await user.click(screen.getByRole("button", { name: /general actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /rename/i }));

    const input = screen.getByRole("textbox");
    await user.clear(input);
    await user.type(input, "New name{Enter}");

    expect(props.onRename).toHaveBeenCalledTimes(1);
    expect(props.onRename).toHaveBeenCalledWith("New name");
    // Edit mode exits: the input is gone and the title heading is back.
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("heading", { name: "General" })).toBeInTheDocument();
  });

  it("commits the rename on blur (focus leaving the input)", async () => {
    const user = userEvent.setup();
    const props = renderSection();

    await user.click(screen.getByRole("button", { name: /general actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /rename/i }));

    const input = screen.getByRole("textbox");
    await user.clear(input);
    await user.type(input, "Blurred name");
    // Move focus away from the input -> blur commits the current draft. (Click a
    // neutral target — a child channel — not the ＋/⋮ controls, which have their own
    // side effects.)
    await user.click(screen.getByRole("button", { name: /general-channel/i }));

    expect(props.onRename).toHaveBeenCalledTimes(1);
    expect(props.onRename).toHaveBeenCalledWith("Blurred name");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("cancels rename on Escape without calling onRename", async () => {
    const user = userEvent.setup();
    const props = renderSection();

    await user.click(screen.getByRole("button", { name: /general actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /rename/i }));

    const input = screen.getByRole("textbox");
    await user.clear(input);
    await user.type(input, "Nope{Escape}");

    expect(props.onRename).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("heading", { name: "General" })).toBeInTheDocument();
  });

  it("shows no destructive menu on the catch-all (no rename/delete/move handlers)", async () => {
    const user = userEvent.setup();
    // Render directly with ONLY the required props so the rename/delete/move handlers are
    // genuinely absent — exactOptionalPropertyTypes forbids passing them as `undefined`, and
    // the renderSection helper would otherwise default them to vi.fn() and show the menu.
    const onAddChannel = vi.fn();
    render(
      <CategorySection
        id="__uncategorized__"
        title="Channels"
        collapsed={false}
        onToggleCollapse={vi.fn()}
        onAddChannel={onAddChannel}
      >
        <button>unsorted-channel</button>
      </CategorySection>,
    );

    // The ⋮ menu is hidden entirely, so there are no menu items at all.
    expect(screen.queryByRole("button", { name: /channels actions/i })).toBeNull();
    expect(screen.queryByRole("menuitem")).toBeNull();

    // Quick-add is still available on the catch-all.
    await user.click(screen.getByRole("button", { name: /add channel to channels/i }));
    expect(onAddChannel).toHaveBeenCalledTimes(1);
  });
});
