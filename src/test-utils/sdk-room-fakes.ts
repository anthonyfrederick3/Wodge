import type { Room } from "matrix-js-sdk";

/**
 * A joined `m.space`-type `Room` fake — enough surface for `roomToDto`,
 * `spaceToDto`, `isSpace`, and `isJoinedRoom`. `getStateEvents` serves a
 * non-null create event (so `hasCreateEvent`/`isSpace` pass) and empty/null for
 * everything else. Shared by the create-space contract harness and the Web
 * create-space unit test so the 18-line fake lives in one place.
 */
export function spaceRoomFake(roomId: string, name: string): Room {
  return {
    roomId,
    name,
    isSpaceRoom: () => true,
    getMyMembership: () => "join",
    getJoinedMemberCount: () => 1,
    getLastActiveTimestamp: () => 1000,
    getAvatarUrl: () => null,
    getLiveTimeline: () => ({
      getState: () => ({
        getStateEvents: (type: string, key?: string) => {
          if (type === "m.room.create") return key === undefined ? [{}] : {};
          return key === undefined ? [] : null;
        },
      }),
    }),
  } as unknown as Room;
}
