import { describe, it, expect } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { ManageServerUsers } from "./ManageServerUsers";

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
      { userId: "@old:agency.gov", displayName: "Old", isServerAdmin: false, deactivated: true },
    ],
  });
}

describe("ManageServerUsers", () => {
  it("lists accounts with server-admin / deactivated / you badges", async () => {
    renderWithProviders(<ManageServerUsers />, { dataLayer: adminLayer() });

    const me = (await screen.findByText(SESSION.userId)).closest("li") as HTMLElement;
    expect(within(me).getByText("server admin")).toBeInTheDocument();
    expect(within(me).getByText("you")).toBeInTheDocument();
    // No actions against yourself.
    expect(within(me).queryByRole("button", { name: /deactivate/i })).toBeNull();

    const old = screen.getByText("@old:agency.gov").closest("li") as HTMLElement;
    expect(within(old).getByText("deactivated")).toBeInTheDocument();
    expect(within(old).queryByRole("button", { name: /deactivate/i })).toBeNull();
  });

  it("deactivates an account after the two-step confirm", async () => {
    const user = userEvent.setup();
    const dataLayer = adminLayer();
    renderWithProviders(<ManageServerUsers />, { dataLayer });

    const bob = (await screen.findByText("@bob:agency.gov")).closest("li") as HTMLElement;
    await user.click(within(bob).getByRole("button", { name: /deactivate/i }));
    // Two-step: nothing happened yet; the confirm spells out the consequence.
    expect(within(bob).getByText(/signed out everywhere/i)).toBeInTheDocument();
    await user.click(within(bob).getByRole("button", { name: /^deactivate$/i }));

    await waitFor(async () => {
      const users = await dataLayer.listUsers(null, 50);
      expect(users.items.find((u) => u.userId === "@bob:agency.gov")?.deactivated).toBe(true);
    });
    // The refreshed list shows the badge (and the actions are gone).
    await waitFor(() => {
      const row = screen.getByText("@bob:agency.gov").closest("li") as HTMLElement;
      expect(within(row).getByText("deactivated")).toBeInTheDocument();
    });
  });

  it("resets a password only once one is typed, and never renders it after", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ManageServerUsers />, { dataLayer: adminLayer() });

    const bob = (await screen.findByText("@bob:agency.gov")).closest("li") as HTMLElement;
    await user.click(within(bob).getByRole("button", { name: /reset password/i }));
    const submit = within(bob).getByRole("button", { name: /^set password$/i });
    expect(submit).toBeDisabled();

    await user.type(within(bob).getByLabelText(/new password for @bob/i), "n3w-pass");
    await user.click(submit);

    // The entry closes on success; the password never persists in the DOM.
    await waitFor(() => {
      expect(within(bob).queryByLabelText(/new password for @bob/i)).toBeNull();
    });
    expect(screen.queryByDisplayValue("n3w-pass")).toBeNull();
  });

  it("creates an account from the form and shows it in the list", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ManageServerUsers />, { dataLayer: adminLayer() });
    await screen.findByText("@bob:agency.gov");

    const submit = screen.getByRole("button", { name: /create account/i });
    expect(submit).toBeDisabled(); // needs username AND password
    await user.type(screen.getByLabelText(/new account username/i), "carol");
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText(/new account password/i), "c4rol-pass");
    await user.click(submit);

    // No display name → the row title falls back to the id (so it appears twice).
    expect((await screen.findAllByText("@carol:agency.gov")).length).toBeGreaterThan(0);
    // The form cleared, and the password never lingers in the DOM.
    expect(screen.queryByDisplayValue("c4rol-pass")).toBeNull();
  });

  it("surfaces an already-exists refusal inline", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ManageServerUsers />, { dataLayer: adminLayer() });
    await screen.findByText("@bob:agency.gov");

    await user.type(screen.getByLabelText(/new account username/i), "bob");
    await user.type(screen.getByLabelText(/new account password/i), "some-pass");
    await user.click(screen.getByRole("button", { name: /create account/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/already exists/i);
  });

  it("filters accounts by id or display name", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ManageServerUsers />, { dataLayer: adminLayer() });
    await screen.findByText("@bob:agency.gov");

    await user.type(screen.getByLabelText(/filter accounts/i), "old");
    await waitFor(() => {
      expect(screen.queryByText("@bob:agency.gov")).toBeNull();
    });
    expect(screen.getByText("@old:agency.gov")).toBeInTheDocument();
  });
});
