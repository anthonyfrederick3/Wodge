import { test, expect, type Page } from "@playwright/test";

/**
 * Admin / manage-console flows against the seeded in-memory data layer (the seed
 * signs in as a SERVER ADMIN — see src/data/e2e/e2e-data-layer.ts). Backend-free.
 * The manage console lives in the account ⋯ menu.
 *
 * Console shape (post-redesign): a full-width home of destination CARDS you drill
 * into; per-row actions live behind a ⋯ menu; creating an account is a dialog
 * behind the section banner's "New account" button.
 *
 * State isolation: each Playwright test gets a fresh page → a fresh app boot →
 * `selectDataLayer` builds a new InMemoryDataLayer from SEED (the constructor
 * copies the seed into its own Maps, never mutating SEED), so the mutation tests
 * below don't bleed into each other.
 */
test.describe("manage console (seeded server admin)", () => {
  async function openManageConsole(page: Page) {
    await page.goto("/");
    await page.getByRole("button", { name: /account menu/i }).click();
    await page.getByRole("menuitem", { name: /manage console/i }).click();
    await expect(page.getByRole("heading", { name: "Manage" })).toBeVisible();
  }

  async function openUsers(page: Page) {
    await openManageConsole(page);
    // The "Users" destination is a card (its name carries the count + blurb).
    await page.getByRole("button", { name: /users/i }).click();
    await expect(page.getByText("@bob:agency.gov")).toBeVisible();
  }

  async function openAllRooms(page: Page) {
    await openManageConsole(page);
    await page.getByRole("button", { name: /all rooms/i }).click();
    await expect(page.getByText("!townhall:agency.gov")).toBeVisible();
  }

  test("opens from the account menu for a server admin", async ({ page }) => {
    await openManageConsole(page);
    // Manage mode replaces the chat shell.
    await expect(page.getByRole("navigation", { name: /conversations/i })).toBeHidden();
  });

  test("lists server users, including a deactivated one", async ({ page }) => {
    await openUsers(page);
    await expect(page.getByText("@carol:agency.gov")).toBeVisible();
    // Carol is seeded deactivated → the badge shows.
    await expect(page.getByText("deactivated", { exact: true })).toBeVisible();
  });

  test("returns to the chat shell via Done", async ({ page }) => {
    await openManageConsole(page);
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("navigation", { name: /conversations/i })).toBeVisible();
  });

  test("creates an account, which appears in the list", async ({ page }) => {
    await openUsers(page);
    // Create is a dialog behind the section banner's "New account".
    await page.getByRole("button", { name: "New account" }).click();
    // The localpart is qualified to the admin's home domain (agency.gov) by the data layer.
    await page.getByLabel("New account username").fill("newagent");
    await page.getByLabel("New account password").fill("s3cret-passphrase");
    await page.getByLabel("New account display name").fill("New Agent");
    await page.getByRole("button", { name: "Create account" }).click();

    // The created account round-trips through the data layer + query invalidation into the list.
    await expect(page.getByText("@newagent:agency.gov")).toBeVisible();
    await expect(page.getByText("New Agent")).toBeVisible();
    // The dialog closes on success (the form is gone, not just cleared).
    await expect(page.getByLabel("New account username")).toBeHidden();
  });

  test("deactivates a user (two-step confirm) and the badge appears", async ({ page }) => {
    await openUsers(page);
    // Filter to Bob so the row + its actions are unambiguous (Carol is already deactivated).
    await page.getByLabel("Filter accounts").fill("bob");
    await expect(page.getByText("@bob:agency.gov")).toBeVisible();
    await expect(page.getByText("@carol:agency.gov")).toBeHidden();

    // Actions live behind the row's ⋯ menu; the destructive one opens an inline
    // confirm, and only then does the mutation fire.
    await page.getByRole("button", { name: /manage bob/i }).click();
    await page.getByRole("menuitem", { name: "Deactivate" }).click();
    await expect(page.getByText(/Deactivate @bob:agency\.gov\?/)).toBeVisible();
    await page.getByRole("button", { name: "Deactivate" }).click();

    // Bob's row now carries the deactivated badge (and the ⋯ menu is gone).
    await expect(page.getByText("deactivated")).toBeVisible();
    await expect(page.getByRole("button", { name: /manage bob/i })).toBeHidden();
  });

  test("resets a user's password and the entry closes on success", async ({ page }) => {
    await openUsers(page);
    await page.getByLabel("Filter accounts").fill("bob");
    await expect(page.getByText("@bob:agency.gov")).toBeVisible();

    await page.getByRole("button", { name: /manage bob/i }).click();
    await page.getByRole("menuitem", { name: "Reset password" }).click();
    const field = page.getByLabel("New password for @bob:agency.gov");
    await expect(field).toBeVisible();
    await field.fill("brand-new-passphrase");
    await page.getByRole("button", { name: "Set password" }).click();

    // Success closes the inline entry (the reset changes no listed field, so there's no badge to
    // assert — the entry collapsing without an error IS the success signal).
    await expect(field).toBeHidden();
    await expect(page.getByText(/couldn’t|error|failed/i)).toHaveCount(0);
  });

  test("destroys a room (two-step confirm) and it leaves the list", async ({ page }) => {
    await openAllRooms(page);
    await page.getByLabel("Filter server rooms").fill("Town Hall");
    await expect(page.getByText("!townhall:agency.gov")).toBeVisible();

    await page.getByRole("button", { name: /manage town hall/i }).click();
    await page.getByRole("menuitem", { name: "Destroy room" }).click();
    await expect(page.getByText(/Destroy Town Hall\?/)).toBeVisible();
    await page.getByRole("button", { name: "Destroy" }).click();

    // The room is purged from the Admin API view (in-memory: deleted from the map).
    await expect(page.getByText("!townhall:agency.gov")).toHaveCount(0);
  });
});
