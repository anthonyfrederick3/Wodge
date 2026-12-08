import { test, expect, type Page } from "@playwright/test";

/**
 * Org-sidebar keyboard organization + accessibility, in a real browser against the
 * seeded in-memory data layer (VITE_E2E=1 dev server at :5174, backend-free — see
 * src/data/e2e/e2e-data-layer.ts). jsdom has no layout and no dnd-kit pointer/keyboard
 * sensor, so this is the one place the categorized Home rail is exercised end to end.
 *
 * The seed boots signed in straight into the Shell's Home rail (`ChannelsNav`). Its
 * channels are public except one invite-only channel ("classified"), so the lock
 * affordance is assertable. Categories are NOT seeded (the in-memory seed has no
 * account-data field) — they are created through the UI here, which is the point:
 * it exercises the create + move-to-category + persist path through global account data.
 */
test.describe("org sidebar: keyboard organization + a11y (seeded in-memory)", () => {
  const rail = (page: Page) => page.getByRole("navigation", { name: "Conversations" });

  // (a) The terminology sweep titles the Home rail "Channels" + "Direct messages";
  // the old "Rooms" heading is gone.
  test("titles the Home rail Channels + Direct messages, never Rooms", async ({ page }) => {
    await page.goto("/");
    const nav = rail(page);
    await expect(nav.getByRole("heading", { name: "Channels" })).toBeVisible();
    await expect(nav.getByRole("heading", { name: "Direct messages" })).toBeVisible();
    await expect(nav.getByRole("heading", { name: "Rooms" })).toHaveCount(0);
  });

  // (b) The invite-only seed channel wears the lock affordance; every other channel
  // is a public `#`, so this title is unique.
  test("shows the invite-only channel's lock affordance", async ({ page }) => {
    await page.goto("/");
    const nav = rail(page);
    await expect(nav.getByRole("button", { name: /classified/i })).toBeVisible();
    await expect(nav.getByTitle("Invite-only channel")).toBeVisible();
    await expect(nav.getByTitle("Invite-only channel")).toHaveCount(1);
  });

  // (c) Organization works end to end from the UI: create a category, move a channel
  // into it via the row's keyboard-operable "Move to category" menu, and confirm the
  // move survived a re-query of the account-data-backed store.
  test("organizes a channel into a new category from the UI and it persists", async ({ page }) => {
    await page.goto("/");
    const nav = rail(page);

    // Boot state: engineering sits in the "Channels" catch-all.
    await expect(
      nav.getByRole("region", { name: "Channels" }).getByRole("button", { name: /engineering/i }),
    ).toBeVisible();

    // Create a category via the "New category" control (button reveals an inline input).
    await nav.getByRole("button", { name: "New category" }).click();
    const nameInput = page.getByRole("textbox", { name: "New category name" });
    await nameInput.fill("Priority");
    await nameInput.press("Enter");
    await expect(nav.getByRole("region", { name: "Priority" })).toBeVisible();

    // Move engineering into it via the row's overflow menu — the keyboard user's
    // cross-category path (a pointer drag is the other). Open the submenu with the
    // keyboard (ArrowRight), then choose the target category.
    const engRow = page
      .getByRole("listitem")
      .filter({ has: page.getByRole("button", { name: /engineering/i }) });
    await engRow.getByRole("button", { name: "Move to category" }).click();
    const moveTo = page.getByRole("menuitem", { name: "Move to category" });
    await expect(moveTo).toBeVisible();
    await moveTo.press("ArrowRight");
    await page.getByRole("menuitem", { name: "Priority" }).click();

    // Re-query, NOT a full page.reload(): the backend-free in-memory seed is
    // reconstructed on every document load, so a reload would RESET the store, not
    // demonstrate persistence. The assignment instead routes through global account
    // data (setGlobalAccountData -> account_data.updated -> the sidebar query refetches
    // via getGlobalAccountData), so the regrouped rail below reflects the persisted
    // store re-read from account data, not just optimistic component state.
    await expect(
      nav.getByRole("region", { name: "Priority" }).getByRole("button", { name: /engineering/i }),
    ).toBeVisible();
    await expect(
      nav.getByRole("region", { name: "Channels" }).getByRole("button", { name: /engineering/i }),
    ).toHaveCount(0);
  });

  // (d) The open channel is marked with aria-current after selection.
  test("marks the open channel with aria-current", async ({ page }) => {
    await page.goto("/");
    const nav = rail(page);
    const general = nav.getByRole("button", { name: /general/i });
    await expect(general).not.toHaveAttribute("aria-current", "true");
    await general.click();
    await expect(general).toHaveAttribute("aria-current", "true");
  });

  // Category-header reorder for keyboard users: the header's ⋮ "Move up"/"Move down"
  // menu (deterministic, headless-safe). Header dragging itself is pointer-only — the
  // collapse button doubles as the drag handle (press-drag reorders, click collapses),
  // so there is no keyboard-drag sensor to flake here.
  test("keyboard-reorders category headers via the header menu (Move up/down)", async ({
    page,
  }) => {
    await page.goto("/");
    const nav = rail(page);

    for (const name of ["Alpha", "Bravo"]) {
      await nav.getByRole("button", { name: "New category" }).click();
      const input = page.getByRole("textbox", { name: "New category name" });
      await input.fill(name);
      await input.press("Enter");
      await expect(nav.getByRole("region", { name })).toBeVisible();
    }

    const headerOrder = () =>
      nav
        .locator("section[data-category-id]")
        .evaluateAll((sections) => sections.map((s) => s.getAttribute("aria-label") ?? ""));

    // Header dragging is now pointer-only (a category's collapse button is the drag
    // handle; a press-drag reorders, a click collapses). The keyboard-accessible
    // reorder path is the header's ⋮ menu — deterministic and headless-safe. Layout:
    // [userCat, userCat, "Channels" catch-all]; the catch-all always renders last, so
    // the top user category has a "Move down". Move it down and confirm the two swap.
    const before = await headerOrder();
    const [top] = before;
    if (top === undefined) throw new Error("expected at least one user category");

    // Drive the menu by KEYBOARD — this is the point of the test (the a11y reorder
    // path now that header drag is pointer-only): focus the ⋮ trigger, open it with
    // Enter, then activate "Move down" with Enter.
    await nav
      .getByRole("region", { name: top })
      .getByRole("button", { name: `${top} actions` })
      .press("Enter");
    await page.getByRole("menuitem", { name: /move down/i }).press("Enter");

    await expect.poll(async () => (await headerOrder())[0]).not.toBe(top);
  });
});
