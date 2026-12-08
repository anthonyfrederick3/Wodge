import { describe, it, expect } from "vitest";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import type { EventByType } from "@chat/contracts/events";
import type { ContractHarness } from "./reaction-contract";

const ROOM = "!r:agency.gov";

function message(id: string, senderId: string): EventDTO {
  return {
    id,
    roomId: ROOM,
    senderId,
    senderDisplayName: senderId,
    ts: 1000,
    content: { kind: "text", plain: "delete me" },
    reactions: [],
    status: "sent",
  };
}

/**
 * Reusable redaction-behavior contract. redactMessage does not preflight
 * ownership (the homeserver authorizes), so the shared contract only covers the
 * outcomes both layers guarantee: a `timeline.redaction` emission and `NotFound`
 * for an unknown event.
 */
export function describeRedactionContract(name: string, makeHarness: () => ContractHarness): void {
  describe(`${name} — redaction contract`, () => {
    it("rejects an unknown event with NotFound", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage(ROOM, message("$m", "@alice:agency.gov"));
      await expect(layer.redactMessage(ROOM, "$missing", null)).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("emits timeline.redaction when a message is redacted", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage(ROOM, message("$m", "@alice:agency.gov"));
      const received: EventByType<"timeline.redaction">[] = [];
      layer.subscribe("timeline.redaction", (e) => received.push(e));
      await layer.redactMessage(ROOM, "$m", null);
      expect(received).toContainEqual({ type: "timeline.redaction", roomId: ROOM, eventId: "$m" });
    });
  });
}

/**
 * Reusable admin-redaction contract: `redactEvent(roomId, eventId, reason)` is
 * the moderator path for deleting *another* user's message. Both layers resolve
 * the room (rejecting an unknown one with NotFound) and, like `redactMessage`,
 * leave authorization to the homeserver — so the shared outcomes are a room
 * guard and a `timeline.redaction` emission.
 */
export function describeAdminRedactContract(
  name: string,
  makeHarness: () => ContractHarness,
): void {
  describe(`${name} — admin redaction contract`, () => {
    it("rejects an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.redactEvent("!missing:agency.gov", "$m", null)).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("emits timeline.redaction when an admin redacts another user's message", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage(ROOM, message("$m", "@bob:agency.gov"));
      const received: EventByType<"timeline.redaction">[] = [];
      layer.subscribe("timeline.redaction", (e) => received.push(e));
      await layer.redactEvent(ROOM, "$m", "spam");
      expect(received).toContainEqual({ type: "timeline.redaction", roomId: ROOM, eventId: "$m" });
    });
  });
}
