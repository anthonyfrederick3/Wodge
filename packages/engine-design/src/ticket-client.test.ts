import { describe, expect, it, vi } from "vitest";
import { createTicketSource, type TicketMint } from "./ticket-client.ts";

const TARGET = { fileId: "f-1", pageId: "pg-1", teamId: "tm-1" };
const mintResult = (over: Partial<TicketMint> = {}): TicketMint => ({
  ticket: "t-1",
  expiresAt: 1_000_000,
  target: TARGET,
  ...over,
});

describe("caching", () => {
  it("mints on first use and reuses the held ticket", async () => {
    const mint = vi.fn(() => Promise.resolve(mintResult()));
    const source = createTicketSource(mint, { now: () => 0 });
    expect(await source.get()).toBe("t-1");
    expect(await source.get()).toBe("t-1");
    expect(mint).toHaveBeenCalledOnce();
  });

  it("serves the target from the same mint the ticket came from", async () => {
    const mint = vi.fn(() => Promise.resolve(mintResult()));
    const source = createTicketSource(mint, { now: () => 0 });
    expect(await source.getTarget()).toEqual(TARGET);
    await source.get();
    expect(mint).toHaveBeenCalledOnce();
  });

  it("collapses a concurrent burst into a single mint", async () => {
    const mint = vi.fn(() => Promise.resolve(mintResult()));
    const source = createTicketSource(mint, { now: () => 0 });
    await Promise.all([source.get(), source.get(), source.getTarget()]);
    expect(mint).toHaveBeenCalledOnce();
  });
});

describe("renewal", () => {
  it("renews before the ticket expires, not after", async () => {
    let clock = 0;
    const mint = vi
      .fn<() => Promise<TicketMint>>()
      .mockResolvedValueOnce(mintResult({ ticket: "t-1", expiresAt: 60_000 }))
      .mockResolvedValueOnce(mintResult({ ticket: "t-2", expiresAt: 120_000 }));
    const source = createTicketSource(mint, { now: () => clock });
    expect(await source.get()).toBe("t-1");
    // Inside the 30s renew window before 60_000: the next get mints again.
    clock = 40_000;
    expect(await source.get()).toBe("t-2");
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it("mints again after invalidate, rather than replaying a rejected ticket", async () => {
    const mint = vi
      .fn<() => Promise<TicketMint>>()
      .mockResolvedValueOnce(mintResult({ ticket: "t-1" }))
      .mockResolvedValueOnce(mintResult({ ticket: "t-2" }));
    const source = createTicketSource(mint, { now: () => 0 });
    await source.get();
    source.invalidate();
    expect(await source.get()).toBe("t-2");
    expect(mint).toHaveBeenCalledTimes(2);
  });
});

describe("failures", () => {
  it("propagates a mint failure and does not cache it", async () => {
    const mint = vi
      .fn<() => Promise<TicketMint>>()
      .mockRejectedValueOnce(new Error("gateway said no"))
      .mockResolvedValueOnce(mintResult({ ticket: "t-2" }));
    const source = createTicketSource(mint, { now: () => 0 });
    await expect(source.get()).rejects.toThrow("gateway said no");
    // The failure left nothing cached, so the next call mints afresh.
    expect(await source.get()).toBe("t-2");
    expect(mint).toHaveBeenCalledTimes(2);
  });
});
