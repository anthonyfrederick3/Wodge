import { test, expect, type Page } from "@playwright/test";
import { SYNAPSE_URL, loginViaApi, registerUser, signInFreshUser } from "./synapse";

/**
 * Jam boards, end to end: the real app, a real Synapse, and the REAL sync
 * relay. Every link here is unit-tested where it lives — the mint, the ticket,
 * the socket, the reconciliation, the capability graders — and this spec is
 * the only place they are tested JOINED, in a real browser, over real sockets.
 *
 * Needs, beyond the `synapse` project's homeserver:
 *  - the relay on :8787 (`cd jam-sync && npm run dev`), reached through the
 *    vite dev proxy at `/jam-sync` — exactly what production nginx routes;
 *  - nothing else. `boardServiceUserId` is unset in dev, so no invite rides
 *    along with enabling boards — the rooms here are PUBLIC precisely so the
 *    relay's join-on-demand can let itself in, which is itself half the point:
 *    a board in a room the service has never seen opens anyway.
 *
 * Self-skips (honestly, like the rest of the project) when either service is
 * missing, so `npm run e2e` stays green on a machine running neither.
 *
 * NOT here, deliberately:
 *  - "find a board by the text drawn on it" — board-kit ships the search
 *    (`board-search.ts`) but no Chat surface is wired to it yet; there is no
 *    real UI to drive. The test belongs beside that wiring when it lands.
 *  - a separate DM flavour — DMs render the same `RoomView`, so the Boards
 *    tab driven here IS the DM surface; a DM copy would re-test room plumbing.
 */

// NOT configurable, deliberately: the browser reaches the relay only through
// the vite dev proxy, whose target is hard-coded to :8787 in vite.config.ts —
// an env override here would change what this probe checks without changing
// what the app talks to, and the suite would declare itself ready against a
// relay the tests never use.
const JAM_SYNC_URL = "http://127.0.0.1:8787";

async function relayReachable(): Promise<boolean> {
  try {
    const resp = await fetch(`${JAM_SYNC_URL}/health`, { signal: AbortSignal.timeout(2_000) });
    return resp.ok;
  } catch {
    return false;
  }
}

async function synapseUpToo(): Promise<boolean> {
  try {
    const resp = await fetch(`${SYNAPSE_URL}/_matrix/client/versions`, {
      signal: AbortSignal.timeout(2_000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/**
 * A PUBLIC room, created over the API: the spec is about boards, not the
 * room-creation dialog (flows the e2ee spec already drives). Public join rule
 * for two reasons — the second user joins without an invite dance, and the
 * relay's join-on-demand can accept a room it holds no invite to.
 */
async function createPublicRoom(token: string, name: string): Promise<string> {
  const resp = await fetch(`${SYNAPSE_URL}/_matrix/client/v3/createRoom`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ name, preset: "public_chat" }),
  });
  if (!resp.ok) throw new Error(`createRoom failed: HTTP ${String(resp.status)}`);
  return ((await resp.json()) as { room_id: string }).room_id;
}

async function joinRoom(token: string, roomId: string): Promise<void> {
  const joined = await fetch(
    `${SYNAPSE_URL}/_matrix/client/v3/join/${encodeURIComponent(roomId)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: "{}",
    },
  );
  if (!joined.ok) throw new Error(`join failed: HTTP ${String(joined.status)}`);
}

/** Read-modify-write the room's power levels to set one user's level. */
async function setUserPowerLevel(
  adminToken: string,
  roomId: string,
  userId: string,
  level: number,
): Promise<void> {
  const stateUrl = `${SYNAPSE_URL}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.power_levels`;
  const current = await fetch(stateUrl, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  if (!current.ok) throw new Error(`read power_levels failed: HTTP ${String(current.status)}`);
  const content = (await current.json()) as { users?: Record<string, number> };
  content.users = { ...content.users, [userId]: level };
  const put = await fetch(stateUrl, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
    body: JSON.stringify(content),
  });
  if (!put.ok) throw new Error(`write power_levels failed: HTTP ${String(put.status)}`);
}

/** From the signed-in Home shell: open the named room and land on its Activities tab. */
async function openBoardsTab(page: Page, roomName: string): Promise<void> {
  await page.getByRole("button", { name: roomName }).first().click();
  await expect(page.getByRole("heading", { name: roomName })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /^Activities$/ }).click();
}

/**
 * The live canvas, by its observable shape: a real `<canvas>` inside the
 * board surface host. The engine mounts it only after the socket delivered a
 * snapshot, so visibility here is the whole chain — mint, ticket, join,
 * socket, snapshot — having succeeded.
 */
const liveCanvas = (page: Page) => page.locator(".bk-surface-host canvas").first();

test.describe("jam boards against the real relay", () => {
  let ready = false;
  test.beforeAll(async () => {
    ready = (await synapseUpToo()) && (await relayReachable());
  });

  test.beforeEach(() => {
    test.skip(
      !ready,
      `needs Synapse at ${SYNAPSE_URL} and the relay at ${JAM_SYNC_URL} — ` +
        `start verification/'s compose and \`cd jam-sync && npm run dev\``,
    );
    // Crypto bootstrap + excalidraw chunk + live socket over a dev server.
    test.setTimeout(240_000);
  });

  test("enables boards, creates a jam, and renders the live canvas", async ({ page }) => {
    const username = await signInFreshUser(page);
    const { token } = await loginViaApi(username);
    const roomName = `e2e-jam-${Date.now().toString(36)}`;
    await createPublicRoom(token, roomName);

    await openBoardsTab(page, roomName);

    // The classification banner is present before any board exists — the list
    // surface carries it too, and it is not dismissible. Exact copy verified
    // against ClassificationBanner.tsx, not assumed from the plan.
    await expect(page.getByTestId("classification-banner").first()).toContainText(
      /not end-to-end encrypted/i,
    );

    // Boards are not enabled in a fresh room: the setup action renders instead
    // of a create button that would fail. Enabling writes the power-level
    // threshold into the ROOM (Matrix enforces it, not just this client).
    await page.getByRole("button", { name: "Enable boards" }).click();
    await page.getByRole("button", { name: "+ New" }).click({ timeout: 30_000 });
    await page.getByRole("menuitem", { name: "New jam board" }).click();
    // Creation asks for the name now — "Untitled board" is typed, not implied.
    await page.getByRole("textbox", { name: /board title/i }).fill("Untitled board");
    await page.getByRole("button", { name: "Create" }).click();

    // The new tile appears from the server's echo of the state event.
    await page
      .getByRole("button", { name: /Untitled board/ })
      .first()
      .click({ timeout: 30_000 });

    // The canvas mounts only after mint → ticket → socket → snapshot succeeded
    // against the real relay — which had never seen this room and let itself
    // in through the pending-invite-free public join (join-on-demand). The
    // budget is dominated by the DEV SERVER, not the relay: the canvas chunk
    // is enormous, and a vite instance that has never served it cold-transforms
    // the whole graph on first request — observed >60s once, warm ~2s after.
    await expect(liveCanvas(page)).toBeVisible({ timeout: 120_000 });

    // The open-board banner now knows the discussion's encryption (public
    // room, unencrypted) and says so — the two-sentence form, per Step 1.
    await expect(page.getByTestId("classification-banner").first()).toContainText(
      /Comments are not encrypted either/i,
    );

    // Full grant for the creator: the shell offers its one real control
    // (Comment — the edit palette is the canvas's own), and the canvas is
    // editable, not in view mode.
    await expect(
      page.getByRole("toolbar", { name: "Board tools" }).getByRole("button", { name: "Comment" }),
    ).toBeVisible();
    await expect(page.locator(".excalidraw--view-mode")).toHaveCount(0);
  });

  test("a demoted user loses edit tools on a live board", async ({ browser, page }) => {
    // The whole capability chain, joined: the homeserver demotes, the relay
    // re-grades within its revalidation interval, the engine reports the
    // narrowed grant, the shell intersects it out of the toolbar. Every link
    // is unit-tested; only here do they run against each other for real.
    //
    // The toolbar narrowing cannot say WHICH grader moved first — the shell
    // sees the power-level change by sync about when the relay's revalidation
    // does — but both run live here, and the user-visible outcome is the
    // intersection this asserts.
    // Two full sign-ins, a canvas mount, and a double revalidation window
    // (below) — this test's honest budget is minutes, and each wait states why.
    test.setTimeout(480_000);
    const creator = await signInFreshUser(page);
    const { token: creatorToken } = await loginViaApi(creator);
    const roomName = `e2e-demote-${Date.now().toString(36)}`;
    const roomId = await createPublicRoom(creatorToken, roomName);

    await openBoardsTab(page, roomName);
    await page.getByRole("button", { name: "Enable boards" }).click();
    await page.getByRole("button", { name: "+ New" }).click({ timeout: 30_000 });
    await page.getByRole("menuitem", { name: "New jam board" }).click();
    // Creation asks for the name now — "Untitled board" is typed, not implied.
    await page.getByRole("textbox", { name: /board title/i }).fill("Untitled board");
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("button", { name: /Untitled board/ }).first()).toBeVisible({
      timeout: 30_000,
    });

    // The second user: their own browser, their own crypto, their own grant.
    const context = await browser.newContext();
    const theirPage = await context.newPage();
    try {
      const member = `e2e-demoted-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
      await registerUser(member);
      const { token: memberToken, userId: memberId } = await loginViaApi(member);
      await joinRoom(memberToken, roomId);

      // Sign the member into the UI (same recovery-code ride-through).
      await theirPage.goto("/");
      await theirPage.getByLabel(/server url/i).fill(SYNAPSE_URL);
      await theirPage.getByLabel(/username/i).fill(member);
      await theirPage.getByLabel(/password/i).fill("e2e-crypto-pass-1");
      await theirPage.getByRole("button", { name: /^sign in$/i }).click();
      await expect(theirPage.getByText("Save your recovery code")).toBeVisible({
        timeout: 90_000,
      });
      await theirPage.getByLabel(/saved my recovery code/i).check();
      await theirPage.getByRole("button", { name: /^continue$/i }).click();

      await openBoardsTab(theirPage, roomName);
      await theirPage
        .getByRole("button", { name: /Untitled board/ })
        .first()
        .click({ timeout: 30_000 });
      // Same cold-transform budget as the first test — whichever runs first
      // pays the dev server's one-time cost.
      await expect(liveCanvas(theirPage)).toBeVisible({ timeout: 120_000 });

      // Edit from users_default (0) ≥ the edit threshold (0): the canvas is
      // editable — its own palette is the edit surface now, and view mode is
      // its truthful signal.
      await expect(theirPage.locator(".excalidraw--view-mode")).toHaveCount(0);

      // The homeserver demotes — below the edit threshold, on a LIVE board.
      await setUserPowerLevel(creatorToken, roomId, memberId, -1);

      // The relay revalidates on its ACL interval (60s in dev), and the
      // bridge's grade CACHE (60s) can stack on top: a revalidation landing
      // just after the demotion may be answered from a grade cached just
      // before it, and only the next interval sees the truth. Worst case is
      // therefore ~two windows, and the budget says so rather than flaking on
      // the honest tail. The assertion is the user-visible one — the canvas
      // itself flips to view mode and withholds its edit palette.
      await expect(theirPage.locator(".excalidraw--view-mode")).toBeVisible({
        timeout: 180_000,
      });
      // Not a crash and not a blank pane: the board is still open, read-only —
      // and commenting, which the demotion did not touch, is still offered.
      await expect(liveCanvas(theirPage)).toBeVisible();
      await expect(
        theirPage
          .getByRole("toolbar", { name: "Board tools" })
          .getByRole("button", { name: "Comment" }),
      ).toBeVisible();
    } finally {
      await context.close();
    }
  });
});
