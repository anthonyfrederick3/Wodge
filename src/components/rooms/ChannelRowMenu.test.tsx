import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ChannelRowMenu } from "./ChannelRowMenu";

const ROOM = "!room:agency.gov";
const CATEGORIES = [
  { id: "team", name: "Team" },
  { id: "ops", name: "Ops" },
];

function setup() {
  const onAssign = vi.fn();
  const onUnassign = vi.fn();
  render(
    <ChannelRowMenu
      roomId={ROOM}
      categories={CATEGORIES}
      onAssign={onAssign}
      onUnassign={onUnassign}
    />,
  );
  return { onAssign, onUnassign };
}

/** Open the "Move to category" submenu with the keyboard and return once its
 *  items are on screen. */
async function openSubmenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /move to category/i }));
  const subTrigger = await screen.findByRole("menuitem", { name: /move to category/i });
  subTrigger.focus();
  await user.keyboard("{ArrowRight}");
}

describe("ChannelRowMenu", () => {
  it("assigns the channel to a chosen category from the keyboard", async () => {
    const user = userEvent.setup();
    const { onAssign, onUnassign } = setup();

    await openSubmenu(user);
    const ops = await screen.findByRole("menuitem", { name: "Ops" });
    ops.focus();
    await user.keyboard("{Enter}");

    expect(onAssign).toHaveBeenCalledWith(ROOM, "ops");
    expect(onUnassign).not.toHaveBeenCalled();
  });

  it("moves the channel back to the catch-all via the Channels entry", async () => {
    const user = userEvent.setup();
    const { onAssign, onUnassign } = setup();

    await openSubmenu(user);
    const channels = await screen.findByRole("menuitem", { name: "Channels" });
    channels.focus();
    await user.keyboard("{Enter}");

    expect(onUnassign).toHaveBeenCalledWith(ROOM);
    expect(onAssign).not.toHaveBeenCalled();
  });

  it("lists every category plus the Channels catch-all", async () => {
    const user = userEvent.setup();
    setup();

    await openSubmenu(user);
    expect(await screen.findByRole("menuitem", { name: "Team" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Ops" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Channels" })).toBeInTheDocument();
  });
});
