import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventByType } from "@chat/contracts/events";

const ROOM = "!r:agency.gov";

/**
 * Harness for the outbound (resend / cancel) contract. `seedFailedEcho` plants
 * an unsent local echo addressable by `txnId` — an `EventDTO` in the timeline
 * for InMemory, a NOT_SENT `MatrixEvent` in the live timeline for Web.
 */
export interface OutboundContractHarness {
  layer: MatrixDataLayer;
  seedFailedEcho: (roomId: string, txnId: string) => void;
}

/**
 * Reusable resend/cancel contract. Both layers guarantee the same outcomes:
 * `NotFound` for a txn with no matching unsent echo, a resolving call for a
 * seeded one, and a `timeline.event` emission so the central router refetches
 * the page (re-queuing the echo for resend; dropping it for cancel). Layer-
 * specific mechanics (SDK resendEvent vs. in-memory status flip) live in each
 * implementation's own unit tests.
 */
export function describeOutboundContract(
  name: string,
  makeHarness: () => OutboundContractHarness,
): void {
  describe(`${name} — outbound (resend/cancel) contract`, () => {
    it("rejects resend of an unknown txn with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.resendMessage(ROOM, "no-such-txn")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("rejects cancel of an unknown txn with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.cancelMessage(ROOM, "no-such-txn")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("resolves resend of a seeded failed echo and emits timeline.event", async () => {
      const { layer, seedFailedEcho } = makeHarness();
      seedFailedEcho(ROOM, "t1");
      const received: EventByType<"timeline.event">[] = [];
      layer.subscribe("timeline.event", (e) => received.push(e));
      await expect(layer.resendMessage(ROOM, "t1")).resolves.toBeUndefined();
      expect(received.some((e) => e.roomId === ROOM)).toBe(true);
    });

    it("resolves cancel of a seeded failed echo and emits timeline.event", async () => {
      const { layer, seedFailedEcho } = makeHarness();
      seedFailedEcho(ROOM, "t1");
      const received: EventByType<"timeline.event">[] = [];
      layer.subscribe("timeline.event", (e) => received.push(e));
      await expect(layer.cancelMessage(ROOM, "t1")).resolves.toBeUndefined();
      expect(received.some((e) => e.roomId === ROOM)).toBe(true);
    });
  });
}
