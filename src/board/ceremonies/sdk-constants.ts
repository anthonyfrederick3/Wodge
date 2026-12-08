import type { Direction, RoomStateEvent } from "matrix-js-sdk";

/**
 * The handful of `matrix-js-sdk` constants ceremony code needs, RESTATED here
 * instead of imported.
 *
 * **Why the duplication is deliberate.** `src/main.tsx` states the rule: the
 * SDK belongs in the chunk the data layer's dynamic import lands in, never the
 * entry. Ceremony modules sit in the EAGER graph — `useRetroLive` renders on
 * every room-list row and in every room header, `ActivitiesPanel` is a static
 * import of `RoomView` — so `import { EventType } from "matrix-js-sdk"` in one
 * of them is not a small thing. A type-only import is erased and costs
 * nothing; a VALUE import drags the whole library into the file every visitor
 * fetches before they have done anything. That is exactly what happened: it
 * put startup JS at 453 kB gzip against a 200 kB budget, ~280 kB of it library
 * nobody signed in yet can use.
 *
 * These modules never needed the library. They need four strings — the client
 * itself arrives from the data layer, which already lives in the lazy chunk.
 *
 * **What keeps them honest.** `sdk-constants.test.ts` imports the real SDK and
 * asserts every constant below against it. A test file may import freely — it
 * ships nowhere — and that test is the ONLY thing standing between these
 * literals and silent drift from the library, so it travels with this file:
 * add a constant here, pin it there, and never delete the pin while the
 * constant lives.
 */

/**
 * `EventTimeline.FORWARDS` — which end of a timeline `getState` reads. Also
 * the Matrix `dir` parameter's forward value, so the string is spec-fixed;
 * the cast is only needed because the SDK types the parameter as its own
 * nominal string enum.
 */
export const TIMELINE_FORWARDS = "f" as unknown as Direction;

/** `EventType.RoomPowerLevels` — the room's permission state event. */
export const ROOM_POWER_LEVELS_EVENT = "m.room.power_levels";

/** `EventType.RoomMessage` — the timeline event retro cards ride on (§3.4). */
export const ROOM_MESSAGE_EVENT = "m.room.message";

/**
 * `RoomStateEvent.Events` — the SDK's own emitter key for "room state
 * changed".
 *
 * The one entry here that is NOT a Matrix protocol string: nothing in the spec
 * fixes it, so it is the SDK's to rename in any release, and a rename would
 * make the ceremony store's `subscribe` silently stop firing rather than fail
 * loudly. Its pin therefore carries more weight than the others', and it has a
 * second one: `matrix-ceremony-harness`'s fake client registers a listener
 * only for the REAL enum, so the store's subscription tests fail too if this
 * copy stops matching.
 */
export const SDK_ROOM_STATE_EVENTS = "RoomState.events" as unknown as RoomStateEvent.Events;
