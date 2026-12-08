import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventByType } from "@chat/contracts/events";
import { DataLayerError } from "../errors";

const ROOM = "!r:agency.gov";

/** Harness for the invite-user contract. `seedRoom` plants a room to invite into. */
export interface InviteUserHarness {
  layer: MatrixDataLayer;
  seedRoom: (roomId: string) => void;
}

/**
 * Reusable invite-user contract. Both layers must invite into a seeded room
 * (emitting room.updated so the member list refreshes) and reject an unknown
 * room with NotFound.
 */
export function describeInviteUserContract(
  name: string,
  makeHarness: () => InviteUserHarness,
): void {
  describe(`${name} — invite-user contract`, () => {
    it("invites a user and emits room.updated", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const received: EventByType<"room.updated">[] = [];
      layer.subscribe("room.updated", (e) => received.push(e));

      await layer.inviteUser(ROOM, "@bob:agency.gov");

      expect(received.some((e) => e.roomId === ROOM)).toBe(true);
    });

    it("rejects an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.inviteUser("!missing:agency.gov", "@bob:agency.gov")).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "NotFound",
      );
    });

    it("rejects a blank user id with InvalidInput", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await expect(layer.inviteUser(ROOM, "   ")).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "InvalidInput",
      );
    });
  });
}
