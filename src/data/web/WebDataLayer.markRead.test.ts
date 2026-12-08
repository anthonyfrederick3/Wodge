import { describe, it, expect, vi } from "vitest";
import { ReceiptType, type MatrixClient, type MatrixEvent } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { WebDataLayer } from "./WebDataLayer";

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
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
  const event = { getId: () => eventId } as unknown as MatrixEvent;
  return {
    roomId: "!r:agency.gov",
    findEventById: (id: string) => (id === eventId ? event : null),
    _event: event,
  };
}

describe("WebDataLayer.markRead", () => {
  it("sends a read receipt for the matching event", async () => {
    const room = roomWithEvent("$e1");
    const sendReadReceipt = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({ getRoom: () => room, sendReadReceipt });
    await layer.markRead("!r:agency.gov", "$e1");
    expect(sendReadReceipt).toHaveBeenCalledWith(room._event, ReceiptType.Read);
  });

  it("sends a private read receipt when receiptType is read.private", async () => {
    const room = roomWithEvent("$e1");
    const sendReadReceipt = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({ getRoom: () => room, sendReadReceipt });
    await layer.markRead("!r:agency.gov", "$e1", { receiptType: "read.private" });
    expect(sendReadReceipt).toHaveBeenCalledWith(room._event, ReceiptType.ReadPrivate);
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = loggedInLayer({ getRoom: () => null });
    await expect(layer.markRead("!missing:agency.gov", "$e1")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("rejects an unknown event with NotFound", async () => {
    const layer = loggedInLayer({ getRoom: () => roomWithEvent("$e1") });
    await expect(layer.markRead("!r:agency.gov", "$other")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(layer.markRead("!r:agency.gov", "$e1")).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });
});
