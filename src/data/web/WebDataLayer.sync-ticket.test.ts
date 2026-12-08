import { describe, it, expect, vi, afterEach } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { WebDataLayer } from "./WebDataLayer";

/**
 * How the browser gets a board sync credential.
 *
 * The properties worth pinning are about the credential and about which failures
 * a user can retry: the access token travels in a header and never in a URL, a
 * refusal is a permission error, and the relay being unreachable is not.
 */

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const ROOM = "!r:agency.gov";
const BOARD = `${ROOM}|abc`;
const FORGE_ORIGIN = "http://forge.localhost:5174";

const layerWith = (
  response: unknown,
  options: { jamSyncUrl?: string; token?: string | null } = {},
) => {
  const room = { roomId: ROOM } as unknown as Room;
  const client = {
    getRoom: (id: string) => (id === ROOM ? room : null),
    getAccessToken: () => (options.token === undefined ? "user-token" : options.token),
  } as unknown as MatrixClient;
  const layer = new WebDataLayer(
    options.jamSyncUrl === undefined ? {} : { jamSyncUrl: options.jamSyncUrl },
  );
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = client;
  internal.session = SESSION;
  const fetchImpl = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchImpl);
  return { layer, fetchImpl };
};

const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });
const status = (code: number) => ({
  ok: false,
  status: code,
  json: () => Promise.resolve({ error: "no" }),
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WebDataLayer.forgeSession", () => {
  it("mints against the pinned forge origin with a Bearer header (never a URL) and include creds", async () => {
    const { layer, fetchImpl } = layerWith(ok({ expiresAt: 123 }));
    expect(await layer.forgeSession(FORGE_ORIGIN)).toEqual({ expiresAt: 123 });
    expect(fetchImpl).toHaveBeenCalledWith(
      `${FORGE_ORIGIN}/forge/_gateway/session`,
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: { Authorization: "Bearer user-token" },
      }),
    );
  });

  it("maps a 401 to NotAuthenticated and a 5xx to a recoverable NetworkError", async () => {
    await expect(layerWith(status(401)).layer.forgeSession(FORGE_ORIGIN)).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
    await expect(layerWith(status(503)).layer.forgeSession(FORGE_ORIGIN)).rejects.toMatchObject({
      code: "NetworkError",
    });
  });

  it("rejects an incomplete session (no expiresAt)", async () => {
    await expect(layerWith(ok({})).layer.forgeSession(FORGE_ORIGIN)).rejects.toMatchObject({
      code: "NetworkError",
    });
  });

  it("requires an access token", async () => {
    await expect(
      layerWith(ok({ expiresAt: 1 }), { token: null }).layer.forgeSession(FORGE_ORIGIN),
    ).rejects.toMatchObject({ code: "NotAuthenticated" });
  });
});

describe("WebDataLayer.boardSyncTicket", () => {
  it("returns the ticket the relay minted", async () => {
    const { layer } = layerWith(ok({ ticket: "opaque-ticket" }));
    expect(await layer.boardSyncTicket(BOARD)).toBe("opaque-ticket");
  });

  it("sends the access token in a header and not in the URL", async () => {
    // A query parameter would be logged by proxies, kept in history and forwarded
    // in `Referer`. The relay refuses that form; this is the other half.
    const { layer, fetchImpl } = layerWith(ok({ ticket: "t" }));
    await layer.boardSyncTicket(BOARD);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/jam-sync/ticket");
    expect(url).not.toContain("user-token");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer user-token");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ boardId: BOARD }));
  });

  it("does not double the slash when the relay url has a trailing one", async () => {
    // Some proxies normalise `//ticket` and others 404 it.
    const { layer, fetchImpl } = layerWith(ok({ ticket: "t" }), {
      jamSyncUrl: "https://relay.agency.gov/",
    });
    await layer.boardSyncTicket(BOARD);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://relay.agency.gov/ticket");
  });

  it("refuses an id that is not a board id without asking the relay", async () => {
    // The board id names the room whose access control applies; guessing a
    // boundary would be guessing which room governs the board.
    const { layer, fetchImpl } = layerWith(ok({ ticket: "t" }));
    for (const bad of ["no-separator", "|abc", `${ROOM}|`, `${ROOM}|a|b`]) {
      await expect(layer.boardSyncTicket(bad)).rejects.toMatchObject({ code: "InvalidInput" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not send a credential for a room we are not in", async () => {
    const { layer, fetchImpl } = layerWith(ok({ ticket: "t" }));
    await expect(layer.boardSyncTicket("!other:agency.gov|abc")).rejects.toMatchObject({
      code: "NotFound",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a refusal as a permission error", async () => {
    const { layer } = layerWith(status(403));
    await expect(layer.boardSyncTicket(BOARD)).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("does not report an unreachable relay as a refusal", async () => {
    // A permission error is final and a user acts on it by giving up. The relay
    // being down, or unable to reach the homeserver itself (503), is a retry.
    for (const code of [500, 502, 503, 504]) {
      const { layer } = layerWith(status(code));
      await expect(layer.boardSyncTicket(BOARD)).rejects.toMatchObject({
        code: "NetworkError",
        recoverable: true,
      });
    }
  });

  it("does not retry a deleted board", async () => {
    // Reconnect logic acts on a recoverable error by asking again, so a deletion
    // classified as an outage retries forever and reads as a service fault.
    const { layer } = layerWith(status(410));
    await expect(layer.boardSyncTicket(BOARD)).rejects.toMatchObject({
      code: "NotFound",
      recoverable: false,
    });
  });

  it("reports a rejected session as unauthenticated", async () => {
    const { layer } = layerWith(status(401));
    await expect(layer.boardSyncTicket(BOARD)).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });

  it("does not return a body that carries no ticket", async () => {
    for (const body of [{}, { ticket: "" }, { ticket: 7 }, null, "ticket"]) {
      const { layer } = layerWith(ok(body));
      await expect(layer.boardSyncTicket(BOARD)).rejects.toMatchObject({ code: "NetworkError" });
    }
  });

  it("reports a transport failure as recoverable", async () => {
    const { layer } = layerWith(ok({ ticket: "t" }));
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    await expect(layer.boardSyncTicket(BOARD)).rejects.toMatchObject({
      code: "NetworkError",
      recoverable: true,
    });
  });

  it("does not ask for a ticket without an access token", async () => {
    const { layer, fetchImpl } = layerWith(ok({ ticket: "t" }), { token: null });
    await expect(layer.boardSyncTicket(BOARD)).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

/**
 * designTicket mirrors boardSyncTicket, plus one thing jam has not: the design
 * service must be a MEMBER of the board's room, and on a room's FIRST design
 * board the mint answers 424 while the gateway is still accepting Chat's invite.
 * That window is transient, so the layer retries it rather than failing the open;
 * a 403 refusal is not that window and is not retried.
 */
describe("WebDataLayer.designTicket", () => {
  const designBody = () =>
    ok({
      ticket: "design-ticket",
      expiresAt: 1_000_000,
      target: { fileId: "f1", pageId: "p1", teamId: "t1" },
    });

  const designLayer = (fetchImpl: unknown) => {
    const room = { roomId: ROOM } as unknown as Room;
    const client = {
      getRoom: (id: string) => (id === ROOM ? room : null),
      getAccessToken: () => "user-token",
    } as unknown as MatrixClient;
    const layer = new WebDataLayer({});
    const internal = layer as unknown as {
      client: MatrixClient | null;
      session: SessionDTO | null;
    };
    internal.client = client;
    internal.session = SESSION;
    vi.stubGlobal("fetch", fetchImpl);
    return layer;
  };

  it("retries a 424 (the service is still being admitted) and resolves once it joins", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(status(424))
        .mockResolvedValueOnce(status(424))
        .mockResolvedValue(designBody());
      const layer = designLayer(fetchImpl);
      const pending = layer.designTicket(BOARD);
      await vi.runAllTimersAsync();
      expect((await pending).ticket).toBe("design-ticket");
      // Two 424s then success: it did not give up on the first answer.
      expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a persistent 424 as a recoverable error, worth reopening", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn().mockResolvedValue(status(424));
      const layer = designLayer(fetchImpl);
      const assertion = expect(layer.designTicket(BOARD)).rejects.toMatchObject({
        code: "NetworkError",
        recoverable: true,
      });
      await vi.runAllTimersAsync();
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a 403 — a refusal is not a provisioning delay", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(status(403));
    const layer = designLayer(fetchImpl);
    await expect(layer.designTicket(BOARD)).rejects.toMatchObject({ code: "Forbidden" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
