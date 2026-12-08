import { useEffect, useState } from "react";
import { invalidatesRoomState } from "@chat/contracts/events";
import { useDataLayer } from "../../data/data-layer-context";
import { liveSessionRecord, readSessionRecords } from "./session-records";
import { ceremonyClientOf } from "./ceremony-client";

/**
 * Whether a retro session is LIVE in a room — the signal that escapes the
 * Activities hub (room-activities design §2.5): the room list row wears it as
 * a badge, and the room header offers "Retro live — Join" while the surface
 * is closed.
 *
 * Cadence, stated because the spec asks for the cheapest honest mechanism:
 * there is NO polling and NO network. The session record is Matrix room
 * state, already held in the SDK's sync cache, so each read is a synchronous
 * map walk — taken once on mount and again on every structural
 * `room.updated` for this room, which is exactly the signal a state-event
 * change arrives as (the same one the board catalogue and the capability
 * reads follow). Between events nothing can have changed, so nothing is
 * re-read.
 *
 * Layers without a ceremony client — Tauri, InMemory, a signed-out web
 * layer — answer `false` and take out no subscription: rooms there have no
 * ceremonies, so nothing is ever live (see `ceremonies/ceremony-client.ts`).
 */
export function useRetroLive(roomId: string): boolean {
  const layer = useDataLayer();
  /**
   * Tagged with its source and gated AT RENDER, the house pattern for
   * mount-scoped reads: a bare boolean survives a room or layer change
   * until the effect catches up — the previous room's Join CTA on the new
   * room for a frame, or forever when the new layer has no ceremony client
   * and the effect returns without writing.
   */
  const [held, setHeld] = useState<{
    layer: unknown;
    roomId: string;
    live: boolean;
  } | null>(null);
  useEffect(() => {
    // Probed inside the effect: the accessor answers null while signed out,
    // and a sign-in remounts the tree, so a captured probe cannot go stale.
    const client = ceremonyClientOf(layer);
    if (client === null) return undefined;
    const read = (): void => {
      setHeld({
        layer,
        roomId,
        live: liveSessionRecord(readSessionRecords(client, roomId)) !== null,
      });
    };
    read();
    const off = layer.subscribe("room.updated", (event) => {
      if (event.roomId !== roomId) return;
      // Session state is a state event: it always arrives structural. The
      // narrow kinds (activity, comments) cannot carry it, and re-reading on
      // them would walk the cache once per message in a busy room.
      if (!invalidatesRoomState(event.changed)) return;
      read();
    });
    return () => {
      // A row unmounting mid-scroll must not leave a listener behind; the
      // state itself dies with the component.
      off();
    };
  }, [layer, roomId]);
  return held !== null && held.layer === layer && held.roomId === roomId ? held.live : false;
}
