import { describe, it, expect, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { WebDataLayer } from "./WebDataLayer";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function loggedInLayer(client: object) {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = SESSION;
  return layer;
}

function roomWithEvent(eventId: string) {
  return {
    roomId: "!r:agency.gov",
    findEventById: (id: string) => (id === eventId ? { getId: () => eventId } : null),
  };
}

describe("WebDataLayer.redactMessage", () => {
  it("rejects an unknown event with NotFound", async () => {
    const layer = loggedInLayer({ getRoom: () => null, getUserId: () => SESSION.userId });
    await expect(layer.redactMessage("!r:agency.gov", "$missing", null)).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("redacts the event with no reason", async () => {
    const redactEvent = vi.fn().mockResolvedValue({ event_id: "$x" });
    const layer = loggedInLayer({ getRoom: () => roomWithEvent("$e"), redactEvent });
    await layer.redactMessage("!r:agency.gov", "$e", null);
    expect(redactEvent).toHaveBeenCalledWith("!r:agency.gov", "$e", undefined, undefined);
  });

  it("passes the reason through when provided", async () => {
    const redactEvent = vi.fn().mockResolvedValue({ event_id: "$x" });
    const layer = loggedInLayer({ getRoom: () => roomWithEvent("$e"), redactEvent });
    await layer.redactMessage("!r:agency.gov", "$e", "spam");
    expect(redactEvent).toHaveBeenCalledWith("!r:agency.gov", "$e", undefined, { reason: "spam" });
  });

  it("translates an SDK redact failure into a clean NetworkError", async () => {
    const redactEvent = vi.fn().mockRejectedValue(new Error("offline"));
    const layer = loggedInLayer({ getRoom: () => roomWithEvent("$e"), redactEvent });
    await expect(layer.redactMessage("!r:agency.gov", "$e", null)).rejects.toMatchObject({
      code: "NetworkError",
      message: "Couldn't delete this message.",
    });
  });
});
