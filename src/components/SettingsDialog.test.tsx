import { describe, it, expect, beforeEach, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { renderWithProviders } from "../test-utils/render";
import { InMemoryDataLayer } from "../data/in-memory-data-layer";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { setBroadcastTyping, setPrivateReadReceipts } from "../hooks/usePrivacySettings";
import { SettingsDialog } from "./SettingsDialog";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
  authType: "password",
};

function layerWith(encryption: {
  available: boolean;
  crossSigningReady: boolean;
  keyBackupEnabled: boolean;
  needsRecovery: boolean;
}) {
  return new InMemoryDataLayer({ session: SESSION, encryption });
}

describe("SettingsDialog — encryption section", () => {
  it("shows a persistent 'Set up encryption' action when encryption isn't set up", async () => {
    const dataLayer = layerWith({
      available: true,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: false,
    });
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, { dataLayer });

    // The whole point: an always-visible way in, not one gated on a prior bootstrap error.
    expect(await screen.findByRole("button", { name: /set up encryption/i })).toBeInTheDocument();
  });

  it("reports encryption is on once it's set up", async () => {
    const dataLayer = layerWith({
      available: true,
      crossSigningReady: true,
      keyBackupEnabled: true,
      needsRecovery: false,
    });
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, { dataLayer });

    expect(await screen.findByText(/encryption is on/i)).toBeInTheDocument();
  });

  it("offers recovery-passphrase entry when this device needs recovery", async () => {
    const dataLayer = layerWith({
      available: true,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: true,
    });
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, { dataLayer });

    expect(await screen.findByLabelText(/recovery passphrase/i)).toBeInTheDocument();
  });
});

// The strong passphrase used across the recovery suite (zxcvbn score >= 4 + length floor).
const STRONG = "correct horse battery staple vault 7";

function setUpLayer() {
  return layerWith({
    available: true,
    crossSigningReady: true,
    keyBackupEnabled: true,
    needsRecovery: false,
  });
}

describe("SettingsDialog — change recovery passphrase (existing-user rotation)", () => {
  it("opens a change form warning that the previous recovery key will stop working", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, {
      dataLayer: setUpLayer(),
    });

    await user.click(await screen.findByRole("button", { name: /change recovery passphrase/i }));

    // The destructive-warning copy (Codex P1 #3 — never claim the old key stays valid).
    expect(screen.getByText(/your previous recovery key will stop working/i)).toBeInTheDocument();
  });

  it("keeps submit disabled for a weak passphrase and for a mismatched confirmation", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, {
      dataLayer: setUpLayer(),
    });

    await user.click(await screen.findByRole("button", { name: /change recovery passphrase/i }));
    const submit = screen.getByRole("button", { name: /^change passphrase$/i });
    expect(submit).toBeDisabled();

    // Weak passphrase never enables submit.
    await user.type(screen.getByLabelText("Recovery passphrase"), "weak");
    expect(submit).toBeDisabled();

    // Strong, but a mismatched confirmation keeps it disabled and is flagged.
    await user.clear(screen.getByLabelText("Recovery passphrase"));
    await user.type(screen.getByLabelText("Recovery passphrase"), STRONG);
    await user.type(screen.getByLabelText("Confirm recovery passphrase"), "does-not-match");
    expect(submit).toBeDisabled();
    expect(screen.getByText(/don.t match/i)).toBeInTheDocument();
  });

  it("rotates via changeRecoveryPassphrase and reveals the new recovery key under Advanced", async () => {
    const user = userEvent.setup();
    const dataLayer = setUpLayer();
    const rotate = vi.spyOn(dataLayer, "changeRecoveryPassphrase");
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, { dataLayer });

    await user.click(await screen.findByRole("button", { name: /change recovery passphrase/i }));
    await user.type(screen.getByLabelText("Recovery passphrase"), STRONG);
    await user.type(screen.getByLabelText("Confirm recovery passphrase"), STRONG);

    const submit = screen.getByRole("button", { name: /^change passphrase$/i });
    await waitFor(() => {
      expect(submit).toBeEnabled();
    });
    await user.click(submit);

    // The rotation op runs with the NEW passphrase — never fresh bootstrap.
    await waitFor(() => {
      expect(rotate).toHaveBeenCalledWith(STRONG);
    });

    // The new base58 escrow is revealed only under the Advanced disclosure.
    const advanced = await screen.findByRole("button", { name: /advanced: recovery key/i });
    expect(screen.queryByTestId("change-recovery-key")).toBeNull();
    await user.click(advanced);
    expect(screen.getByTestId("change-recovery-key")).toHaveTextContent(/EsRo Tate/);
  });
});

describe("SettingsDialog — devices section", () => {
  it("shows only the current session, with 'show more' revealing the rest + sign-out-all", async () => {
    const user = userEvent.setup();
    const dataLayer = new InMemoryDataLayer({
      session: SESSION,
      devices: [
        { deviceId: "OLD_PHONE", displayName: "Old phone" },
        { deviceId: "OLD_LAPTOP", displayName: "Old laptop" },
      ],
    });
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, { dataLayer });

    // Compact by default: the current device is shown, the others are behind "show more".
    expect(await screen.findByText(/this device/i)).toBeInTheDocument();
    expect(screen.queryByText("Old phone")).toBeNull();

    await user.click(screen.getByRole("button", { name: /show 2 other devices/i }));

    expect(await screen.findByText("Old phone")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign out all other devices/i })).toBeInTheDocument();
  });
});

describe("SettingsDialog — appearance section", () => {
  it("switches the theme from the Light/Dark/System tabs", async () => {
    const user = userEvent.setup();
    const dataLayer = new InMemoryDataLayer({ session: SESSION });
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, { dataLayer });

    const dark = await screen.findByRole("button", { name: "Dark" });
    expect(screen.getByRole("button", { name: "System" })).toHaveAttribute("aria-pressed", "true");

    await user.click(dark);

    expect(dark).toHaveAttribute("aria-pressed", "true");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(window.localStorage.getItem("chat:theme")).toBe("dark");
  });
});

describe("SettingsDialog — profile section", () => {
  it("edits and saves the display name", async () => {
    const user = userEvent.setup();
    const dataLayer = new InMemoryDataLayer({ session: SESSION });
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, { dataLayer });

    const input = await screen.findByLabelText(/display name/i);
    await waitFor(() => {
      expect(input).toHaveValue("Alice"); // pre-filled from the session once it loads
    });
    await user.clear(input);
    await user.type(input, "Alice Cooper");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(async () => {
      expect((await dataLayer.currentSession())?.displayName).toBe("Alice Cooper");
    });
  });
});

describe("SettingsDialog — privacy section", () => {
  // The privacy store is module-level; restore defaults before each test so
  // the switch states are order-independent.
  beforeEach(() => {
    setBroadcastTyping(true);
    setPrivateReadReceipts(false);
    window.localStorage.clear();
  });

  it("shows both toggles with their defaults (typing on, private receipts off)", async () => {
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION }),
    });
    expect(await screen.findByRole("heading", { name: /^privacy$/i })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /broadcast typing indicators/i })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("switch", { name: /send private read receipts/i })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it("toggles flip aria-checked and persist to localStorage", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettingsDialog open onClose={() => undefined} />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION }),
    });
    const typing = await screen.findByRole("switch", { name: /broadcast typing indicators/i });
    await user.click(typing);
    expect(typing).toHaveAttribute("aria-checked", "false");

    const receipts = screen.getByRole("switch", { name: /send private read receipts/i });
    await user.click(receipts);
    expect(receipts).toHaveAttribute("aria-checked", "true");

    expect(JSON.parse(window.localStorage.getItem("chat:privacy") ?? "{}")).toEqual({
      broadcastTyping: false,
      privateReadReceipts: true,
    });
  });
});
