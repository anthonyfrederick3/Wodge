import { describe, it, expect } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { renderWithProviders } from "../../test-utils/render";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { DevicesDialog } from "./DevicesDialog";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
  authType: "password",
};

function layerWith(seed: ConstructorParameters<typeof InMemoryDataLayer>[0]) {
  return new InMemoryDataLayer(seed);
}

describe("DevicesDialog", () => {
  it("lists the current device first with badges and verdicts", async () => {
    const dataLayer = layerWith({
      session: SESSION,
      encryption: { available: true, crossSigningReady: true },
      devices: [
        { deviceId: "LAPTOP", displayName: "Laptop", lastSeenTs: Date.now(), verified: false },
        { deviceId: "BOT", displayName: "Bot", verified: null },
      ],
    });
    renderWithProviders(<DevicesDialog open onClose={() => undefined} />, { dataLayer });

    const items = await screen.findAllByRole("listitem");
    expect(items).toHaveLength(3);
    // Current device: marked, first, verified (encryption is set up).
    expect(items[0]).toHaveTextContent("DEV1");
    expect(items[0]).toHaveTextContent(/this device/i);
    expect(items[0]).toHaveTextContent(/verified/i);
    // Unverified session shows the warning verdict; non-E2EE shows "No encryption".
    expect(items[1]).toHaveTextContent("Laptop");
    expect(items[1]).toHaveTextContent(/not verified/i);
    expect(items[2]).toHaveTextContent(/no encryption/i);
    // Unverified device present → the verify guidance is shown.
    expect(screen.getByText(/enter your recovery passphrase/i)).toBeInTheDocument();
  });

  it("signs out another device after the password confirm", async () => {
    const user = userEvent.setup();
    const dataLayer = layerWith({
      session: SESSION,
      devices: [{ deviceId: "OLD_PHONE", displayName: "Old phone" }],
    });
    renderWithProviders(<DevicesDialog open onClose={() => undefined} />, { dataLayer });

    await user.click(await screen.findByRole("button", { name: /^sign out$/i }));
    const confirm = screen.getByRole("button", { name: /^sign out$/i });
    expect(confirm).toBeDisabled();
    await user.type(screen.getByLabelText(/password to sign out old phone/i), "hunter2");
    await user.click(confirm);

    // The device drops out of the refreshed list.
    await waitFor(() => {
      expect(screen.queryByText("Old phone")).not.toBeInTheDocument();
    });
    await expect(dataLayer.listOwnDevices()).resolves.toHaveLength(1);
  });

  it("signs out ALL other devices at once (the 20-device pain) after one confirm", async () => {
    const user = userEvent.setup();
    const dataLayer = layerWith({
      session: SESSION,
      devices: [
        { deviceId: "OLD_PHONE", displayName: "Old phone" },
        { deviceId: "OLD_LAPTOP", displayName: "Old laptop" },
      ],
    });
    renderWithProviders(<DevicesDialog open onClose={() => undefined} />, { dataLayer });

    await user.click(await screen.findByRole("button", { name: /sign out all other devices/i }));
    await user.type(screen.getByLabelText(/password to sign out all other devices/i), "hunter2");
    await user.click(screen.getByRole("button", { name: /sign out 2 devices/i }));

    // Both other sessions drop out in one shot — only the current device remains.
    await waitFor(() => {
      expect(screen.queryByText("Old phone")).not.toBeInTheDocument();
      expect(screen.queryByText("Old laptop")).not.toBeInTheDocument();
    });
    await expect(dataLayer.listOwnDevices()).resolves.toHaveLength(1);
  });

  it("shows the wrong-password error inline and keeps the confirm open", async () => {
    const user = userEvent.setup();
    // InMemory rejects an empty password; drive the InvalidInput path via a
    // custom layer whose signOutDevice always rejects like a wrong password.
    const dataLayer = layerWith({
      session: SESSION,
      devices: [{ deviceId: "OLD_PHONE", displayName: "Old phone" }],
    });
    const originalSignOut = dataLayer.signOutDevice.bind(dataLayer);
    dataLayer.signOutDevice = async (deviceId: string, password: string) => {
      if (password === "wrong") {
        await originalSignOut(deviceId, ""); // rejects InvalidInput
        return;
      }
      await originalSignOut(deviceId, password);
    };
    renderWithProviders(<DevicesDialog open onClose={() => undefined} />, { dataLayer });

    await user.click(await screen.findByRole("button", { name: /^sign out$/i }));
    await user.type(screen.getByLabelText(/password to sign out old phone/i), "wrong");
    await user.click(screen.getByRole("button", { name: /^sign out$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/password was incorrect/i);
    expect(screen.getByText("Old phone")).toBeInTheDocument();
  });

  it("offers per-device sign-out to SSO sessions via an IdP pop-up (no password field)", async () => {
    const user = userEvent.setup();
    const dataLayer = layerWith({
      session: { ...SESSION, authType: "sso" },
      devices: [
        { deviceId: "LAPTOP", displayName: "Laptop", lastSeenTs: Date.now(), verified: false },
      ],
    });
    renderWithProviders(<DevicesDialog open onClose={() => undefined} />, { dataLayer });

    await screen.findByText("Laptop");
    // Sign-out IS offered to SSO sessions now (was hidden before SSO UIA).
    await user.click(screen.getByRole("button", { name: /^sign out$/i }));
    // SSO affordance: an IdP pop-up hint, NO password field, an enabled confirm.
    expect(screen.getByText(/identity provider in a pop-up/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/password to sign out/i)).toBeNull();
    expect(screen.getByRole("button", { name: /^sign out$/i })).toBeEnabled();
  });

  it("renders nothing fetched while closed", () => {
    const dataLayer = layerWith({ session: SESSION });
    renderWithProviders(<DevicesDialog open={false} onClose={() => undefined} />, { dataLayer });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
