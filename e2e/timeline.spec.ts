import { test, expect } from "@playwright/test";

/**
 * Timeline VIRTUALIZATION (audit-3 A8), verified in a real browser — jsdom has no
 * layout, so the unit suite aliases @tanstack/react-virtual to a render-all double and
 * can't prove windowing. The seeded "scaleroom" holds 300 messages (see
 * src/data/e2e/e2e-data-layer.ts); the loaded page is 50, and only a small viewport
 * window is ever in the DOM.
 */
test.describe("timeline virtualization (scaleroom)", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: /scaleroom/i }).click();
    // Lands at the bottom: the newest message is on screen.
    await expect(page.getByText("Scale message number 299", { exact: true })).toBeVisible();
  });

  test("renders only a small window of the loaded page into the DOM", async ({ page }) => {
    // Message 255 IS loaded (the page is the last 50: 250–299) but sits near the top of
    // that page, so at the bottom it is NOT in the DOM — the virtualization proof.
    await expect(page.getByText("Scale message number 255", { exact: true })).toHaveCount(0);
    // Message 0 isn't even loaded (pagination) — also absent.
    await expect(page.getByText("Scale message number 0", { exact: true })).toHaveCount(0);
    // Far fewer rows in the DOM than the ~50-message loaded window.
    const rendered = await page.locator("[data-index]").count();
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(45);
  });

  test("load-older prepends history without jumping the anchored message", async ({ page }) => {
    const scroller = page.getByTestId("timeline-scroll");
    // Scroll to the top of the loaded window to reveal the "Load older" control.
    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(page.getByRole("button", { name: /load older messages/i })).toBeVisible();

    // Anchor on the oldest currently-loaded message and record where it sits.
    const anchor = page.getByText("Scale message number 250", { exact: true });
    await expect(anchor).toBeVisible();
    const before = await anchor.boundingBox();

    await page.getByRole("button", { name: /load older messages/i }).click();

    // Anchor-on-prepend: the message stays put. Poll so we compare once the refetch +
    // anchor layout effect have settled (older rows prepend ABOVE, off-screen).
    //
    // Tolerance note: the residual is the virtualizer's estimate→measure settling of the
    // overscan rows above the anchor (estimateSize is a rough 84px; real rows measure a
    // frame later), so the exact px is environment-sensitive — observed <120 on local
    // macOS Chromium but a deterministic ~136 on headless Linux CI. A *broken* anchor
    // drifts by the whole prepended page (~thousands of px), so a generous 200px bound
    // still cleanly distinguishes "anchored" from "jumped" without being flaky per-env.
    await expect
      .poll(
        async () => {
          const b = await anchor.boundingBox();
          return Math.round(Math.abs((b?.y ?? 0) - (before?.y ?? 0)));
        },
        { timeout: 5000 },
      )
      .toBeLessThan(200);

    // The window actually grew: scrolling back to the top now reveals deeper history
    // (message 200 was not loaded before) — still windowed until it enters the viewport.
    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(page.getByText("Scale message number 200", { exact: true })).toBeVisible();
  });

  test("sending a message sticks to the bottom", async ({ page }) => {
    const composer = page.getByPlaceholder(/type a message/i);
    await composer.fill("a fresh scale message");
    await composer.press("Enter");
    // The new message renders and is scrolled into view (followed the tail).
    await expect(page.getByText("a fresh scale message", { exact: true })).toBeVisible();
  });

  test("jumping to a search hit scrolls a windowed-out message into view", async ({ page }) => {
    // 260 is loaded but off-screen (windowed out) at the bottom.
    await expect(page.getByText("Scale message number 260", { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: /search messages/i }).click();
    // The search field is an <input type="search"> → searchbox role, not textbox.
    await page.getByRole("searchbox", { name: /search messages/i }).fill("260");
    await page.getByRole("button", { name: /Scale message number 260/i }).click();

    // scrollToIndex brought the previously off-screen message into view.
    await expect(page.getByText("Scale message number 260", { exact: true })).toBeVisible();
  });
});
