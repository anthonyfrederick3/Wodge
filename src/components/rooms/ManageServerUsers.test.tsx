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

/** Open a row's ⋯ menu and pick one of its items (menu items portal to the body). */
async function pickAction(
  user: ReturnType<typeof userEvent.setup>,
  row: HTMLElement,
  item: RegExp,
): Promise<void> {
  await user.click(within(row).getByRole("button", { name: /manage/i }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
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
    await pickAction(user, bob, /deactivate/i);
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
    await pickAction(user, bob, /reset password/i);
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

  it("grants server-admin after the two-step confirm", async () => {
    const user = userEvent.setup();
    const dataLayer = adminLayer();
    renderWithProviders(<ManageServerUsers />, { dataLayer });

    const bob = (await screen.findByText("@bob:agency.gov")).closest("li") as HTMLElement;
    await pickAction(user, bob, /make admin/i);
    // Two-step: the confirm spells out the privilege; nothing changed yet.
    expect(within(bob).getByText(/full control of this homeserver/i)).toBeInTheDocument();
    await user.click(within(bob).getByRole("button", { name: /make admin/i }));

    await waitFor(async () => {
      const users = await dataLayer.listUsers(null, 50);
      expect(users.items.find((u) => u.userId === "@bob:agency.gov")?.isServerAdmin).toBe(true);
    });
  });

  it("clears an account's display name", async () => {
    const user = userEvent.setup();
    const dataLayer = adminLayer();
    renderWithProviders(<ManageServerUsers />, { dataLayer });

    const bob = (await screen.findByText("@bob:agency.gov")).closest("li") as HTMLElement;
    await pickAction(user, bob, /clear name/i);

    await waitFor(async () => {
      const users = await dataLayer.listUsers(null, 50);
      expect(users.items.find((u) => u.userId === "@bob:agency.gov")?.displayName).toBeNull();
    });
  });

  it("offers no actions (no ⋯ menu) against your own account", async () => {
    renderWithProviders(<ManageServerUsers />, { dataLayer: adminLayer() });
    const me = (await screen.findByText(SESSION.userId)).closest("li") as HTMLElement;
    // The self-guard hides the entire action menu on your own row.
    expect(within(me).queryByRole("button", { name: /manage/i })).toBeNull();
  });
});
