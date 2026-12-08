import { describe, it, expect, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { WebDataLayer } from "./WebDataLayer";

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const ROOM = "!r:agency.gov";

function loggedInLayer(client: object) {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = SESSION;
  return layer;
}

function clientWithRoom(extra: Record<string, unknown> = {}) {
  const room = { roomId: ROOM };
  return {
    getUserId: () => SESSION.userId,
    getRoom: (id: string) => (id === ROOM ? room : null),
    ...extra,
  };
}

describe("WebDataLayer.redactEvent", () => {
  it("redacts the event via the SDK, passing the reason", async () => {
    const redactEvent = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer(clientWithRoom({ redactEvent }));
    await layer.redactEvent(ROOM, "$bad", "spam");
    expect(redactEvent).toHaveBeenCalledWith(ROOM, "$bad", undefined, { reason: "spam" });
  });

  it("omits the reason body when reason is null", async () => {
    const redactEvent = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer(clientWithRoom({ redactEvent }));
    await layer.redactEvent(ROOM, "$bad", null);
    expect(redactEvent).toHaveBeenCalledWith(ROOM, "$bad", undefined, undefined);
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null });
    await expect(layer.redactEvent("!missing:agency.gov", "$bad", null)).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("translates a 403 from the SDK into a clean Forbidden", async () => {
    const redactEvent = vi.fn().mockRejectedValue(
      Object.assign(new Error("[403] M_FORBIDDEN (http://hs/…)"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      }),
    );
    const layer = loggedInLayer(clientWithRoom({ redactEvent }));
    await expect(layer.redactEvent(ROOM, "$bad", null)).rejects.toMatchObject({
      code: "Forbidden",
      message: "You don't have permission to delete this message.",
    });
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(layer.redactEvent(ROOM, "$bad", null)).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });
});
