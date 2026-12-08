import { describe, it, expect } from "vitest";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import type { ContractHarness } from "./reaction-contract";

const ROOM = "!r:agency.gov";

function message(id: string, senderId: string): EventDTO {
  return {
    id,
    roomId: ROOM,
    senderId,
    senderDisplayName: senderId,
    ts: 1000,
    content: { kind: "text", plain: "original" },
    reactions: [],
    status: "sent",
  };
}

/**
 * Reusable edit-behavior contract. Both implementations treat the signed-in
 * user as `@alice:agency.gov`, so an own message is authored by Alice and any
 * other sender is "someone else".
 */
export function describeEditContract(name: string, makeHarness: () => ContractHarness): void {
  describe(`${name} — edit contract`, () => {
    it("rejects empty/whitespace content with InvalidInput", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage(ROOM, message("$own", "@alice:agency.gov"));
      await expect(
        layer.editMessage(ROOM, "$own", { kind: "text", plain: "   " }),
      ).rejects.toMatchObject({ code: "InvalidInput" });
    });

    it("rejects an unknown event with NotFound", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage(ROOM, message("$own", "@alice:agency.gov"));
      await expect(
        layer.editMessage(ROOM, "$missing", { kind: "text", plain: "hi" }),
      ).rejects.toMatchObject({ code: "NotFound" });
    });

    it("rejects editing another user's message with Forbidden", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage(ROOM, message("$other", "@bob:agency.gov"));
      await expect(
        layer.editMessage(ROOM, "$other", { kind: "text", plain: "hi" }),
      ).rejects.toMatchObject({ code: "Forbidden" });
    });

    it("edits an own message, returning the new content + edit metadata", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage(ROOM, message("$own", "@alice:agency.gov"));
      const dto = await layer.editMessage(ROOM, "$own", {
        kind: "text",
        plain: "updated",
      });
      expect(dto.content).toEqual({ kind: "text", plain: "updated" });
      expect(dto.edit?.editedAt).toBeGreaterThan(0);
    });
  });
}
