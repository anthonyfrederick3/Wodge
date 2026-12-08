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

/** A fake `m.room.message` event sufficient for eventToDto + edit preflight. */
function messageEvent(id: string, sender: string, body = "old") {
  return {
    getId: () => id,
    getSender: () => sender,
    getRoomId: () => "!r:agency.gov",
    getType: () => "m.room.message",
    getTs: () => 1000,
    isRedacted: () => false,
    getContent: () => ({ msgtype: "m.text", body }),
    getOriginalContent: () => ({ msgtype: "m.text", body }),
    getUnsigned: () => ({}),
    getTxnId: () => undefined,
    status: null,
    getServerAggregatedRelation: () => undefined,
    getRelation: () => null,
    replacingEvent: () => null,
    replacingEventDate: () => undefined,
  };
}

function roomWith(event: ReturnType<typeof messageEvent>) {
  return {
    roomId: "!r:agency.gov",
    findEventById: (id: string) => (id === event.getId() ? event : null),
    getMember: () => null,
  };
}

describe("WebDataLayer.editMessage", () => {
  it("rejects empty/whitespace content with InvalidInput", async () => {
    const layer = loggedInLayer({ getRoom: () => null, getUserId: () => SESSION.userId });
    await expect(
      layer.editMessage("!r:agency.gov", "$e", { kind: "text", plain: "   " }),
    ).rejects.toMatchObject({ code: "InvalidInput" });
  });

  it("rejects an unknown event with NotFound", async () => {
    const layer = loggedInLayer({ getRoom: () => null, getUserId: () => SESSION.userId });
    await expect(
      layer.editMessage("!r:agency.gov", "$missing", { kind: "text", plain: "hi" }),
    ).rejects.toMatchObject({ code: "NotFound" });
  });

  it("rejects editing another user's message with Forbidden", async () => {
    const event = messageEvent("$e", "@bob:agency.gov");
    const layer = loggedInLayer({
      getRoom: () => roomWith(event),
      getUserId: () => SESSION.userId,
    });
    await expect(
      layer.editMessage("!r:agency.gov", "$e", { kind: "text", plain: "hi" }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("sends an m.replace with m.new_content for an own message", async () => {
    const event = messageEvent("$e", SESSION.userId, "old text");
    const sendEvent = vi.fn().mockResolvedValue({ event_id: "$edit" });
    const layer = loggedInLayer({
      getRoom: () => roomWith(event),
      getUserId: () => SESSION.userId,
      sendEvent,
      makeTxnId: () => "txn-edit",
    });
    const dto = await layer.editMessage("!r:agency.gov", "$e", {
      kind: "text",
      plain: "new text",
    });
    expect(sendEvent).toHaveBeenCalledWith(
      "!r:agency.gov",
      "m.room.message",
      expect.objectContaining({
        "m.new_content": { msgtype: "m.text", body: "new text" },
        "m.relates_to": { rel_type: "m.replace", event_id: "$e" },
      }),
      // Our own txn id, tracked so the sent_in_clear shield recognises the edit's echo (N2).
      "txn-edit",
    );
    // Returned DTO keeps the original id, shows the new content + edit metadata.
    expect(dto.id).toBe("$e");
    expect(dto.content).toEqual({ kind: "text", plain: "new text" });
    expect(dto.edit?.original).toEqual({ kind: "text", plain: "old text" });
  });

  it("translates an SDK send failure into a clean NetworkError", async () => {
    const event = messageEvent("$e", SESSION.userId, "old text");
    const sendEvent = vi.fn().mockRejectedValue(new Error("offline"));
    const layer = loggedInLayer({
      getRoom: () => roomWith(event),
      getUserId: () => SESSION.userId,
      sendEvent,
      makeTxnId: () => "txn-edit",
    });
    await expect(
      layer.editMessage("!r:agency.gov", "$e", {
        kind: "text",
        plain: "new text",
      }),
    ).rejects.toMatchObject({ code: "NetworkError", message: "Couldn't edit this message." });
  });
});
