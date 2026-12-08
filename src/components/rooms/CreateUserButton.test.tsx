import { describe, it, expect } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { AdminUserDTO } from "@chat/contracts/dtos/admin";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { CreateUserButton } from "./ManageServerUsers";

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
    adminUsers: [
      { userId: SESSION.userId, displayName: "Admin", isServerAdmin: true, deactivated: false },
      { userId: "@bob:agency.gov", displayName: "Bob", isServerAdmin: false, deactivated: false },
    ],
  });
}

describe("CreateUserButton", () => {
  it("creates an account through the dialog and never leaves the password in the DOM", async () => {
    const user = userEvent.setup();
    const dataLayer = adminLayer();
    renderWithProviders(<CreateUserButton />, { dataLayer });

    await user.click(screen.getByRole("button", { name: /new account/i }));
    const submit = screen.getByRole("button", { name: /create account/i });
    expect(submit).toBeDisabled(); // needs a username AND a password
    await user.type(screen.getByLabelText(/new account username/i), "carol");
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText(/new account password/i), "c4rol-pass");
    await user.click(submit);

    await waitFor(async () => {
      const users = await dataLayer.listUsers(null, 50);
      expect(users.items.some((u) => u.userId === "@carol:agency.gov")).toBe(true);
    });
    // The dialog closes on success (after its exit animation); the password
    // never lingers in the DOM.
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /create account/i })).toBeNull();
    });
    expect(screen.queryByDisplayValue("c4rol-pass")).toBeNull();
  });

  it("surfaces an already-exists refusal inline, leaving the dialog open", async () => {
    const user = userEvent.setup();
    renderWithProviders(<CreateUserButton />, { dataLayer: adminLayer() });

    await user.click(screen.getByRole("button", { name: /new account/i }));
    await user.type(screen.getByLabelText(/new account username/i), "bob");
    await user.type(screen.getByLabelText(/new account password/i), "some-pass");
    await user.click(screen.getByRole("button", { name: /create account/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/already exists/i);
    // Still open so the admin can correct the name.
    expect(screen.getByRole("button", { name: /create account/i })).toBeInTheDocument();
  });

  it("can't be dismissed while a create is in flight", async () => {
    const user = userEvent.setup();
    const dataLayer = adminLayer();
    // Hold the create open so we can observe the pending window — dismissing then
    // would reset the mutation and let a reopen race a second create.
    const original = dataLayer.createUser.bind(dataLayer);
    let release = (): void => {
      /* reassigned synchronously when createUser is invoked below */
    };
    dataLayer.createUser = (localpart, password, displayName): Promise<AdminUserDTO> =>
      new Promise<AdminUserDTO>((resolve) => {
        release = () => {
          resolve(original(localpart, password, displayName));
        };
      });
    renderWithProviders(<CreateUserButton />, { dataLayer });

    await user.click(screen.getByRole("button", { name: /new account/i }));
    await user.type(screen.getByLabelText(/new account username/i), "dave");
    await user.type(screen.getByLabelText(/new account password/i), "d4ve-pass");
    await user.click(screen.getByRole("button", { name: /create account/i }));

    // In flight: Cancel is disabled and Escape can't close the dialog.
    expect(screen.getByRole("button", { name: /cancel/i })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // It settles and closes only once the create resolves.
    release();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });
});
