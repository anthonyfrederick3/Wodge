import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { NewSpaceForm } from "./NewSpaceForm";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function layer(): InMemoryDataLayer {
  return new InMemoryDataLayer({ session: SESSION });
}

describe("NewSpaceForm", () => {
  it("disables Create until a name is entered", async () => {
    const user = userEvent.setup();
    renderWithProviders(<NewSpaceForm onCreated={vi.fn()} />, { dataLayer: layer() });

    expect(screen.getByRole("button", { name: /create space/i })).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: /space name/i }), "Field Office");
    expect(screen.getByRole("button", { name: /create space/i })).toBeEnabled();
  });

  it("creates a private space with parsed invites and hands back the new space", async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const dataLayer = layer();
    const createSpace = vi.spyOn(dataLayer, "createSpace");
    renderWithProviders(<NewSpaceForm onCreated={onCreated} />, { dataLayer });

    await user.type(screen.getByRole("textbox", { name: /space name/i }), "Field Office");
    await user.type(
      screen.getByRole("combobox", { name: /invite people/i }),
      "@bob:agency.gov, @carol:agency.gov",
    );
    await user.click(screen.getByRole("button", { name: /create space/i }));

    await waitFor(() => {
      expect(createSpace).toHaveBeenCalledWith({
        name: "Field Office",
        visibility: "private",
        invite: ["@bob:agency.gov", "@carol:agency.gov"],
      });
    });
    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledTimes(1);
    });
    expect(onCreated.mock.calls[0]?.[0]).toMatchObject({ name: "Field Office" });
    expect(screen.getByRole("textbox", { name: /space name/i })).toHaveValue("");
  });

  it("honors the Public visibility toggle", async () => {
    const user = userEvent.setup();
    const dataLayer = layer();
    const createSpace = vi.spyOn(dataLayer, "createSpace");
    renderWithProviders(<NewSpaceForm onCreated={vi.fn()} />, { dataLayer });

    await user.type(screen.getByRole("textbox", { name: /space name/i }), "Townsquare");
    await user.click(screen.getByRole("button", { name: /^public$/i }));
    await user.click(screen.getByRole("button", { name: /create space/i }));

    await waitFor(() => {
      expect(createSpace).toHaveBeenCalledWith({
        name: "Townsquare",
        visibility: "public",
        invite: [],
      });
    });
  });
});
