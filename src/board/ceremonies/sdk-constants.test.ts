import { EventTimeline, EventType, RoomStateEvent } from "matrix-js-sdk";
import {
  ROOM_MESSAGE_EVENT,
  ROOM_POWER_LEVELS_EVENT,
  SDK_ROOM_STATE_EVENTS,
  TIMELINE_FORWARDS,
} from "./sdk-constants";

/**
 * The pin for `sdk-constants.ts`.
 *
 * This file is the ONE place in the ceremony tree that imports `matrix-js-sdk`
 * for its values, and it may: a test ships nowhere, so it costs no startup
 * bytes. That asymmetry is the entire design — the shipped modules restate the
 * strings so the library stays in the lazy chunk, and this test compares the
 * restatement against the library so it cannot drift there unnoticed. Delete
 * these assertions and a `matrix-js-sdk` upgrade that renames one of them
 * becomes a silent runtime bug: a subscription that never fires, a card that
 * is never found, a power-level read that always answers "no".
 *
 * Asserted with `toBe` against the SDK's own members rather than against
 * hand-written literals, which would only pin the constants to a second copy
 * of the same guess.
 */
describe("ceremony SDK constants match the library they were copied from", () => {
  it("pins the timeline direction", () => {
    expect(TIMELINE_FORWARDS).toBe(EventTimeline.FORWARDS);
  });

  it("pins the power-levels event type", () => {
    expect(ROOM_POWER_LEVELS_EVENT).toBe(EventType.RoomPowerLevels);
  });

  it("pins the room-message event type", () => {
    expect(ROOM_MESSAGE_EVENT).toBe(EventType.RoomMessage);
  });

  it("pins the room-state emitter key", () => {
    // The one with no spec behind it — see the constant's own comment.
    expect(SDK_ROOM_STATE_EVENTS).toBe(RoomStateEvent.Events);
  });
});
