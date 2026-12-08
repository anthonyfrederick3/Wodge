import { describe, it, expect, vi, afterEach } from "vitest";
import { openSsoUiaPopup } from "./sso-uia-popup";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("openSsoUiaPopup", () => {
  it("opens the fallback URL in a popup and resolves once it closes", async () => {
    vi.useFakeTimers();
    const popup = { closed: false } as Window;
    const open = vi.spyOn(window, "open").mockReturnValue(popup);

    const done = openSsoUiaPopup("https://hs.example/…/fallback/web?session=s1");
    expect(open).toHaveBeenCalledWith(
      "https://hs.example/…/fallback/web?session=s1",
      "chat-sso-uia",
      expect.stringContaining("popup"),
    );

    let settled = false;
    void done.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(400);
    expect(settled).toBe(false);

    // User finishes and closes the popup → resolves on the next poll.
    (popup as { closed: boolean }).closed = true;
    await vi.advanceTimersByTimeAsync(400);
    await expect(done).resolves.toBeUndefined();
  });

  it("rejects with a clear message when the popup is blocked", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    await expect(openSsoUiaPopup("https://hs.example/x")).rejects.toThrow(/blocked/i);
  });

  it("times out (rejects + closes the popup + stops polling) if it never closes", async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const popup = { closed: false, close } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);
    const clearInterval = vi.spyOn(window, "clearInterval");

    const done = openSsoUiaPopup("https://hs.example/x");
    const caught = done.catch((e: unknown) => e); // avoid an unhandled rejection before we advance

    // Popup never closes → advance past the 5-minute timeout.
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 500);

    const err = await caught;
    expect(String(err)).toMatch(/timed out/i);
    expect(close).toHaveBeenCalled(); // the abandoned popup is closed
    expect(clearInterval).toHaveBeenCalled(); // the poll interval is cleared (no leak)
  });
});
