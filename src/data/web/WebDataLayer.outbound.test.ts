import { describe, it, expect, vi } from "vitest";
import { EventStatus, type MatrixClient } from "matrix-js-sdk";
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

function roomWithPending(txnId: string) {
  // A failed local echo lives in the live timeline with status NOT_SENT.
  const pending = {
    getTxnId: () => txnId,
    getId: () => `~!r:server:${txnId}`,
    status: EventStatus.NOT_SENT,
  };
  return {
    roomId: "!r:agency.gov",
    getLiveTimeline: () => ({ getEvents: () => [pending] }),
    _pending: pending,
  };
}

describe("WebDataLayer.resendMessage", () => {
  it("resends the matching pending echo", async () => {
    const room = roomWithPending("t1");
    const resendEvent = vi.fn().mockResolvedValue({ event_id: "$x" });
    const layer = loggedInLayer({ getRoom: () => room, resendEvent });
    await layer.resendMessage("!r:agency.gov", "t1");
    expect(resendEvent).toHaveBeenCalledWith(room._pending, room);
  });

  it("rejects an unknown txn with NotFound", async () => {
    const layer = loggedInLayer({ getRoom: () => roomWithPending("t1") });
    await expect(layer.resendMessage("!r:agency.gov", "other")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("translates an SDK resend failure into a clean NetworkError", async () => {
    const room = roomWithPending("t1");
    const resendEvent = vi.fn().mockRejectedValue(new Error("still offline"));
    const layer = loggedInLayer({ getRoom: () => room, resendEvent });
    await expect(layer.resendMessage("!r:agency.gov", "t1")).rejects.toMatchObject({
      code: "NetworkError",
      message: "Couldn't resend this message.",
    });
  });
});

describe("WebDataLayer.cancelMessage", () => {
  it("cancels the matching pending echo", async () => {
    const room = roomWithPending("t1");
    const cancelPendingEvent = vi.fn();
    const layer = loggedInLayer({ getRoom: () => room, cancelPendingEvent });
    await layer.cancelMessage("!r:agency.gov", "t1");
    expect(cancelPendingEvent).toHaveBeenCalledWith(room._pending);
  });

  it("rejects an unknown txn with NotFound", async () => {
    const layer = loggedInLayer({ getRoom: () => roomWithPending("t1") });
    await expect(layer.cancelMessage("!r:agency.gov", "other")).rejects.toMatchObject({
      code: "NotFound",
    });
  });
});
