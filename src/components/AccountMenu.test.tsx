import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { AccountMenu } from "./AccountMenu";

// MediaAvatar pulls in the media/data-layer hooks; the account menu's guards
// don't depend on it, so stub it to keep this a provider-free unit test.
vi.mock("./primitives/MediaAvatar", () => ({
  MediaAvatar: ({ name }: { name: string }) => <span>{name}</span>,
}));

const BASE = {
  displayName: "Alice",
  userId: "@alice:agency.gov",
  uploading: false,
  canManageAnything: false,
  signingOut: false,
  onPickAvatar: vi.fn(),
  onManage: vi.fn(),
  onOpenSettings: vi.fn(),
  onSignOut: vi.fn(),
};

describe("AccountMenu", () => {
  it("disables the picker while an upload is pending (no overlapping uploads)", () => {
    render(<AccountMenu {...BASE} uploading onPickAvatar={vi.fn()} />);
    // Both the avatar button and the hidden file input are disabled, so neither
    // the avatar, the menu item, nor the input can start a second upload.
    expect(screen.getByRole("button", { name: /change your profile image/i })).toBeDisabled();
    expect(screen.getByLabelText("Profile image")).toBeDisabled();
  });

  it("blocks Sign out while a sign-out is already in flight", async () => {
    const user = userEvent.setup();
    const onSignOut = vi.fn();
    render(<AccountMenu {...BASE} signingOut onSignOut={onSignOut} />);

    await user.click(screen.getByRole("button", { name: /account menu/i }));
    const item = await screen.findByRole("menuitem", { name: /signing out/i });
    await user.click(item);
    expect(onSignOut).not.toHaveBeenCalled();
  });

  it("triggers sign out once when idle", async () => {
    const user = userEvent.setup();
    const onSignOut = vi.fn();
    render(<AccountMenu {...BASE} onSignOut={onSignOut} />);

    await user.click(screen.getByRole("button", { name: /account menu/i }));
    await user.click(await screen.findByRole("menuitem", { name: /^sign out$/i }));
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });

  it("blocks Sign out while E2EE setup is in progress (signOutDisabled)", async () => {
    const user = userEvent.setup();
    const onSignOut = vi.fn();
    render(<AccountMenu {...BASE} signOutDisabled onSignOut={onSignOut} />);

    await user.click(screen.getByRole("button", { name: /account menu/i }));
    await user.click(await screen.findByRole("menuitem", { name: /^sign out$/i }));
    expect(onSignOut).not.toHaveBeenCalled();
  });

  it("offers a 'Set up encryption' retry when E2EE setup is incomplete", async () => {
    const user = userEvent.setup();
    const onSetUpEncryption = vi.fn();
    render(<AccountMenu {...BASE} offerEncryptionSetup onSetUpEncryption={onSetUpEncryption} />);

    await user.click(screen.getByRole("button", { name: /account menu/i }));
    await user.click(await screen.findByRole("menuitem", { name: /set up encryption/i }));
    expect(onSetUpEncryption).toHaveBeenCalledTimes(1);
  });

  it("opens the consolidated Settings surface from the Settings item", async () => {
    const user = userEvent.setup();
    const onOpenSettings = vi.fn();
    render(<AccountMenu {...BASE} onOpenSettings={onOpenSettings} />);

    await user.click(screen.getByRole("button", { name: /account menu/i }));
    await user.click(await screen.findByRole("menuitem", { name: /^settings$/i }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("hides the encryption-setup item by default", async () => {
    const user = userEvent.setup();
    render(<AccountMenu {...BASE} />);
    await user.click(screen.getByRole("button", { name: /account menu/i }));
    expect(screen.queryByRole("menuitem", { name: /set up encryption/i })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /restore encryption/i })).toBeNull();
  });

  it("offers a 'Restore encryption' item when this device needs recovery", async () => {
    const user = userEvent.setup();
    const onRestoreEncryption = vi.fn();
    render(
      <AccountMenu {...BASE} offerEncryptionRestore onRestoreEncryption={onRestoreEncryption} />,
    );
    await user.click(screen.getByRole("button", { name: /account menu/i }));
    await user.click(await screen.findByRole("menuitem", { name: /restore encryption/i }));
    expect(onRestoreEncryption).toHaveBeenCalledTimes(1);
  });
});
