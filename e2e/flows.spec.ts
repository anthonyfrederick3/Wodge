import { test, expect } from "@playwright/test";

/**
 * Post-login flows against a seeded in-memory data layer (VITE_E2E=1 dev server).
 * The seed is signed-in, so the app boots straight into the Shell — these exercise
 * room list → open room → send in a real browser, no homeserver. See
 * src/data/e2e/e2e-data-layer.ts for the seed.
 */
test.describe("post-login flows (seeded in-memory)", () => {
  test("boots into the Shell listing the seeded rooms", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("navigation", { name: /conversations/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /general/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /engineering/i })).toBeVisible();
  });

  test("opens a room and shows its seeded timeline", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: /general/i }).click();
    await expect(page.getByText("Welcome to the team")).toBeVisible();
    await expect(page.getByText("Thanks, glad to be here")).toBeVisible();
  });

  test("sends a message and shows the optimistic echo", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: /general/i }).click();
    const composer = page.getByPlaceholder(/type a message/i);
    await composer.fill("hello from e2e");
    await composer.press("Enter");
    await expect(page.getByText("hello from e2e")).toBeVisible();
  });
});

/**
 * The room info panel is 256px wide beside the timeline, and jsdom has no
 * layout — so the one place a row that refuses to shrink shows up is a real
 * browser. It showed up in the app first: a two-button footer that could not
 * wrap made the WHOLE panel scroll sideways, so reaching one button dragged
 * every other row off screen.
 */
test.describe("room info panel fits its column", () => {
  const overflow = (panel: import("@playwright/test").Locator) =>
    panel.evaluate((el) => {
      const scroller = el.querySelector("div.overflow-y-auto") ?? el;
      return scroller.scrollWidth - scroller.clientWidth;
    });

  test("never scrolls sideways, on either surface", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: /general/i }).click();
    await page.getByRole("button", { name: /room actions/i }).click();
    await page.getByRole("menuitem", { name: /room info/i }).click();
    const panel = page.getByRole("complementary", { name: /room information/i });
    await expect(panel).toBeVisible();

    expect(await overflow(panel)).toBeLessThanOrEqual(0);

    // …with the invite field revealed (an input's intrinsic width plus a button
    // is wider than this column)…
    await page.getByRole("button", { name: "Invite people" }).click();
    await expect(page.getByLabel("Invite by user id")).toBeVisible();
    expect(await overflow(panel)).toBeLessThanOrEqual(0);

    // …and on the manage surface, whose settings form is the densest thing here.
    await page.getByRole("button", { name: "Manage room" }).click();
    await expect(page.getByRole("button", { name: "← Back to people" })).toBeVisible();
    expect(await overflow(panel)).toBeLessThanOrEqual(0);
  });
});
