import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import type { EventByType } from "@chat/contracts/events";
import { at } from "../../test-utils/at";

export interface ContractHarness {
  layer: MatrixDataLayer;
  seedMessage: (roomId: string, event: EventDTO) => void;
}

const MSG: EventDTO = {
  id: "$evt",
  roomId: "!r:agency.gov",
  senderId: "@bob:agency.gov",
  senderDisplayName: "Bob",
  ts: 1000,
  content: { kind: "text", plain: "hi" },
  reactions: [],
  status: "sent",
};

/**
 * Reusable reaction-behavior contract, run against any implementation that can
 * provide a {@link ContractHarness}. Kept separate from the full
 * `MatrixDataLayer` contract suite so a reaction-scoped Web harness can run it
 * without implementing every unsupported method.
 */
export function describeReactionContract(name: string, makeHarness: () => ContractHarness): void {
  describe(`${name} — reaction contract`, () => {
    it("rejects empty emoji with InvalidInput", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage("!r:agency.gov", MSG);
      await expect(layer.addReaction("!r:agency.gov", "$evt", "")).rejects.toMatchObject({
        code: "InvalidInput",
      });
    });

    it("rejects an unknown event with NotFound", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage("!r:agency.gov", MSG);
      await expect(layer.addReaction("!r:agency.gov", "$missing", "👍")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("emits timeline.reaction on add", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage("!r:agency.gov", MSG);
      const received: EventByType<"timeline.reaction">[] = [];
      layer.subscribe("timeline.reaction", (e) => received.push(e));
      await layer.addReaction("!r:agency.gov", "$evt", "👍");
      const arg = at(received, 0);
      expect(arg).toMatchObject({
        type: "timeline.reaction",
        roomId: "!r:agency.gov",
        eventId: "$evt",
      });
      expect(arg.reaction.emoji).toBe("👍");
      expect(arg.reaction.count).toBeGreaterThanOrEqual(1);
    });

    it("toggle-off removes the reaction", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage("!r:agency.gov", MSG);
      await layer.addReaction("!r:agency.gov", "$evt", "👍");
      const received: EventByType<"timeline.reaction">[] = [];
      layer.subscribe("timeline.reaction", (e) => received.push(e));
      await layer.removeReaction("!r:agency.gov", "$evt", "👍");
      const last = at(received, received.length - 1);
      expect(last.reaction.reactedByMe).toBe(false);
    });
  });
}
