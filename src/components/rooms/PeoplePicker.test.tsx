import { describe, it, expect, vi } from "vitest";
import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { UserSearchResultDTO } from "@chat/contracts/dtos/admin";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { PeoplePicker } from "./PeoplePicker";

const ALICE: UserSearchResultDTO = { userId: "@asmith:agency.gov", displayName: "Alice Smith" };
const ALBERT: UserSearchResultDTO = { userId: "@ajones:agency.gov", displayName: "Albert Jones" };

/** The picker with its own state, inside a form whose submits are recorded. */
function Harness({ multiple, onSubmit }: { multiple?: boolean; onSubmit: (v: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(value);
      }}
    >
      <PeoplePicker
        value={value}
        onChange={setValue}
        multiple={multiple ?? false}
        ariaLabel="Invite people"
      />
    </form>
  );
}

function renderPicker(
  searchUsers: MatrixDataLayer["searchUsers"],
  { multiple = false }: { multiple?: boolean } = {},
) {
  const onSubmit = vi.fn();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <DataLayerProvider dataLayer={{ searchUsers } as unknown as MatrixDataLayer}>
        <Harness multiple={multiple} onSubmit={onSubmit} />
      </DataLayerProvider>
    </QueryClientProvider>,
  );
  return { input: screen.getByRole("combobox", { name: "Invite people" }), onSubmit };
}

describe("PeoplePicker", () => {
  it("suggests people by name as you type", async () => {
    const searchUsers = vi.fn().mockResolvedValue([ALICE, ALBERT]);
    const { input } = renderPicker(searchUsers);
    await userEvent.type(input, "al");

    expect(await screen.findByRole("option", { name: /Alice Smith/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Albert Jones/ })).toBeInTheDocument();
    expect(input).toHaveAttribute("aria-expanded", "true");
    // Debounced: one search for the settled term, not one per keystroke.
    expect(searchUsers).toHaveBeenLastCalledWith("al", expect.any(Number));
    expect(searchUsers).toHaveBeenCalledTimes(1);
  });

  it("puts the picked person's user id in the field", async () => {
    const { input } = renderPicker(vi.fn().mockResolvedValue([ALICE]));
    await userEvent.type(input, "alice");
    await userEvent.click(await screen.findByRole("option", { name: /Alice Smith/ }));

    expect(input).toHaveValue("@asmith:agency.gov");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("picks with the arrow keys and Enter, without submitting the form", async () => {
    const { input, onSubmit } = renderPicker(vi.fn().mockResolvedValue([ALICE, ALBERT]));
    await userEvent.type(input, "al");
    await screen.findByRole("option", { name: /Albert Jones/ });

    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(screen.getByRole("option", { name: /Albert Jones/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await userEvent.keyboard("{Enter}");

    expect(input).toHaveValue("@ajones:agency.gov");
    expect(onSubmit).not.toHaveBeenCalled();

    // With nothing highlighted, Enter submits as before.
    await userEvent.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledWith("@ajones:agency.gov");
  });

  it("closes the list on Escape and keeps what was typed", async () => {
    const { input } = renderPicker(vi.fn().mockResolvedValue([ALICE]));
    await userEvent.type(input, "ali");
    await screen.findByRole("listbox");
    await userEvent.keyboard("{Escape}");

    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input).toHaveValue("ali");
  });

  it("in a comma-separated list, suggests for the name being typed and appends the pick", async () => {
    const searchUsers = vi.fn().mockResolvedValue([ALBERT]);
    const { input } = renderPicker(searchUsers, { multiple: true });
    await userEvent.type(input, "@asmith:agency.gov, alb");
    await userEvent.click(await screen.findByRole("option", { name: /Albert Jones/ }));

    expect(searchUsers).toHaveBeenLastCalledWith("alb", expect.any(Number));
    expect(input).toHaveValue("@asmith:agency.gov, @ajones:agency.gov, ");
  });

  it("still accepts a typed user id when the search fails", async () => {
    const searchUsers = vi.fn().mockRejectedValue(new Error("directory unavailable"));
    const { input, onSubmit } = renderPicker(searchUsers);
    await userEvent.type(input, "@bob:agency.gov");
    await waitFor(() => {
      expect(searchUsers).toHaveBeenCalled();
    });

    expect(screen.queryByRole("listbox")).toBeNull();
    await userEvent.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledWith("@bob:agency.gov");
  });
});
