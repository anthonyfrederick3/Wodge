import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { NewRoomForm } from "./NewRoomForm";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function layer(): InMemoryDataLayer {
  return new InMemoryDataLayer({ session: SESSION });
}

describe("NewRoomForm", () => {
  it("disables Create until a name is entered", async () => {
    const user = userEvent.setup();
    renderWithProviders(<NewRoomForm onCreated={vi.fn()} />, { dataLayer: layer() });

    expect(screen.getByRole("button", { name: /create channel/i })).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: /channel name/i }), "Project X");
    expect(screen.getByRole("button", { name: /create channel/i })).toBeEnabled();
  });

  it("creates a private room with parsed invites and navigates on success", async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const dataLayer = layer();
    const createRoom = vi.spyOn(dataLayer, "createRoom");
    renderWithProviders(<NewRoomForm onCreated={onCreated} />, { dataLayer });

    await user.type(screen.getByRole("textbox", { name: /channel name/i }), "Project X");
    await user.type(
      screen.getByRole("combobox", { name: /invite people/i }),
      "@bob:agency.gov, @carol:agency.gov",
    );
    await user.click(screen.getByRole("button", { name: /create channel/i }));

    await waitFor(() => {
      expect(createRoom).toHaveBeenCalledWith({
        name: "Project X",
        visibility: "private",
        invite: ["@bob:agency.gov", "@carol:agency.gov"],
      });
    });
    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledTimes(1);
    });
    // The name field clears after a successful create.
    expect(screen.getByRole("textbox", { name: /channel name/i })).toHaveValue("");
  });

  it("shows the encryption toggle DISABLED with a hint when crypto is unavailable", async () => {
    renderWithProviders(<NewRoomForm onCreated={vi.fn()} />, { dataLayer: layer() });
    await screen.findByRole("textbox", { name: /channel name/i });
    // Shown (discoverable) but not usable, with a hint pointing at account setup.
    expect(screen.getByRole("checkbox", { name: /encrypt this room/i })).toBeDisabled();
    expect(screen.getByText(/finish setting up encryption on your account/i)).toBeInTheDocument();
  });

  it("shows the encryption toggle DISABLED until E2EE is fully set up (e.g. needs recovery)", async () => {
    // Crypto available but this device isn't set up yet — offer it, but disabled.
    const dataLayer = new InMemoryDataLayer({
      session: SESSION,
      encryption: { available: true, needsRecovery: true },
    });
    renderWithProviders(<NewRoomForm onCreated={vi.fn()} />, { dataLayer });
    await screen.findByRole("textbox", { name: /channel name/i });
    expect(screen.getByRole("checkbox", { name: /encrypt this room/i })).toBeDisabled();
  });

  it("offers an encryption toggle and creates an encrypted room when fully set up", async () => {
    const user = userEvent.setup();
    const dataLayer = new InMemoryDataLayer({
      session: SESSION,
      encryption: { available: true, crossSigningReady: true, keyBackupEnabled: true },
    });
    const createRoom = vi.spyOn(dataLayer, "createRoom");
    renderWithProviders(<NewRoomForm onCreated={vi.fn()} />, { dataLayer });

    await user.type(screen.getByRole("textbox", { name: /channel name/i }), "Secret");
    await user.click(await screen.findByRole("checkbox", { name: /encrypt this room/i }));
    await user.click(screen.getByRole("button", { name: /create channel/i }));

    await waitFor(() => {
      expect(createRoom).toHaveBeenCalledWith({
        name: "Secret",
        visibility: "private",
        invite: [],
        encrypted: true,
      });
    });
  });

  it("honors the Public visibility toggle", async () => {
    const user = userEvent.setup();
    const dataLayer = layer();
    const createRoom = vi.spyOn(dataLayer, "createRoom");
    renderWithProviders(<NewRoomForm onCreated={vi.fn()} />, { dataLayer });

    await user.type(screen.getByRole("textbox", { name: /channel name/i }), "Townsquare");
    await user.click(screen.getByRole("button", { name: /^public$/i }));
    await user.click(screen.getByRole("button", { name: /create channel/i }));

    await waitFor(() => {
      expect(createRoom).toHaveBeenCalledWith({
        name: "Townsquare",
        visibility: "public",
        invite: [],
      });
    });
  });
});
