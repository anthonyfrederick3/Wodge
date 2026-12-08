import { describe, it, expect } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { ManageServerRooms } from "./ManageServerRooms";

const SESSION: SessionDTO = {
  userId: "@admin:agency.gov",
  displayName: "Admin",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function adminLayer() {
  return new InMemoryDataLayer({
    session: SESSION,
    serverAdmin: true,
    adminRooms: [
      {
        roomId: "!vault:agency.gov",
        name: "Vault",
        joinedMembers: 4,
        encrypted: true,
        isPublic: false,
        isSpace: false,
        creator: "@alice:agency.gov",
      },
      {
        roomId: "!lobby:agency.gov",
        name: "Lobby",
        joinedMembers: 12,
        encrypted: false,
        isPublic: true,
        isSpace: false,
        creator: null,
      },
    ],
  });
}

describe("ManageServerRooms", () => {
  it("lists every server room with its badges", async () => {
    renderWithProviders(<ManageServerRooms />, { dataLayer: adminLayer() });

    const vault = (await screen.findByText("Vault")).closest("li") as HTMLElement;
    expect(within(vault).getByText("e2ee")).toBeInTheDocument();
    expect(within(vault).getByText(/4 members/)).toBeInTheDocument();
    const lobby = screen.getByText("Lobby").closest("li") as HTMLElement;
    expect(within(lobby).getByText("public")).toBeInTheDocument();
  });

  it("destroys a room only after the two-step confirm", async () => {
    const user = userEvent.setup();
    const dataLayer = adminLayer();
    renderWithProviders(<ManageServerRooms />, { dataLayer });

    const vault = (await screen.findByText("Vault")).closest("li") as HTMLElement;
    // Actions live behind the row's ⋯ menu (items portal to the body).
    await user.click(within(vault).getByRole("button", { name: /manage vault/i }));
    await user.click(await screen.findByRole("menuitem", { name: /destroy room/i }));
    // Two-step: the confirm names the room and spells out irreversibility.
    expect(within(vault).getByText(/cannot be undone/i)).toBeInTheDocument();
    const before = await dataLayer.listAllRooms(null, 10);
    expect(before.items.some((r) => r.roomId === "!vault:agency.gov")).toBe(true);

    await user.click(within(vault).getByRole("button", { name: /^destroy$/i }));
    await waitFor(async () => {
      const rooms = await dataLayer.listAllRooms(null, 10);
      expect(rooms.items.some((r) => r.roomId === "!vault:agency.gov")).toBe(false);
    });
    await waitFor(() => {
      expect(screen.queryByText("Vault")).toBeNull();
    });
  });

  it("filters rooms by name or id", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ManageServerRooms />, { dataLayer: adminLayer() });
    await screen.findByText("Vault");

    await user.type(screen.getByLabelText(/filter server rooms/i), "lobby");
    await waitFor(() => {
      expect(screen.queryByText("Vault")).toBeNull();
    });
    expect(screen.getByText("Lobby")).toBeInTheDocument();
  });
});
