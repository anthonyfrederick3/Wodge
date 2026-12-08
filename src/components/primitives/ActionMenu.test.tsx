import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ActionMenu, ActionMenuItem } from "./ActionMenu";

describe("ActionMenu", () => {
  it("opens on the labelled trigger and fires an item's onSelect", async () => {
    const onSelect = vi.fn();
    render(
      <ActionMenu label="Room actions">
        <ActionMenuItem onSelect={onSelect}>Members</ActionMenuItem>
      </ActionMenu>,
    );
    expect(screen.queryByRole("menuitem")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Room actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Members" }));
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it("tints danger items", async () => {
    render(
      <ActionMenu label="Actions">
        <ActionMenuItem danger onSelect={() => undefined}>
          Delete
        </ActionMenuItem>
      </ActionMenu>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions" }));
    expect(await screen.findByRole("menuitem", { name: "Delete" })).toHaveClass("text-danger");
  });
});
