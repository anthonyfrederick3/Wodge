import { test, expect } from "@playwright/test";

/**
 * Backend-free smoke: the real app boots to the sign-in surface and its
 * client-side guards work. No homeserver is contacted until a login is
 * submitted, so these are deterministic + offline. This is the browser-level
 * flow coverage (boot → render → routing → sign-in) that unit tests can only
 * approximate with everything mocked.
 */
test.describe("sign-in surface (no backend)", () => {
  test("boots to the sign-in screen with the app title + credential fields", async ({ page }) => {
    await page.goto("/");

    // Branding heading (default appName "AstroNote"), rendered once the data layer
    // resolves and the signed-out view mounts.
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    // The password sign-in form: server URL (pre-filled), username, password,
    // and a submit — all present without touching the network.
    await expect(page.getByLabel(/server url/i)).toBeVisible();
    await expect(page.getByLabel(/username/i)).toBeVisible();
    await expect(page.getByLabel(/password/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /^sign in$/i })).toBeVisible();
  });

  test("blocks submit with empty credentials (client-side required)", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: /^sign in$/i }).click();

    // Native `required` validation blocks submission: we stay on the sign-in
    // screen and the empty username field reports invalid — no network call.
    const username = page.getByLabel(/username/i);
    await expect(username).toBeVisible();
    const usernameValid = await username.evaluate((el) => (el as HTMLInputElement).validity.valid);
    expect(usernameValid).toBe(false);
  });

  test("keeps the pre-filled default homeserver URL", async ({ page }) => {
    await page.goto("/");
    // The unpinned default config seeds the server field so first-run is one step.
    await expect(page.getByLabel(/server url/i)).toHaveValue(/^https?:\/\/.+/);
  });
});
