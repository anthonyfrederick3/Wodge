import { RoomStateEvent, type MatrixClient } from "matrix-js-sdk";

/**
 * A fake homeserver shared by several single-user clients.
 *
 * This topology is the point, not an implementation shortcut: room state and
 * timeline are shared, room account data is partitioned per user, and no client
 * can read another's. A single-client fake would let a bug that reads someone
 * else's drafts pass silently — which is the one thing the ceremony privacy
 * model rests on.
 */

interface StoredEvent {
  readonly type: string;
  readonly sender: string;
  readonly content: unknown;
  readonly stateKey?: string;
  /** The id the send returned, so timeline reads can thread replies to it. */
  readonly eventId?: string;
  /**
   * A monotonic stand-in for `origin_server_ts`. Ordering is what readers
   * derive from it — records predating `startedAt` sort by this — so the
   * harness guarantees order, not wall-clock plausibility.
   */
  readonly ts?: number;
}

export interface PowerLevels {
  users: Record<string, number>;
  events: Record<string, number>;
  users_default: number;
  state_default: number;
}

export interface FakeHomeserver {
  readonly roomId: string;
  /** Joined members, mutable so tests can simulate a mid-ceremony join. */
  members: string[];
  /**
   * Enforced on every state write, so a room that has not opted in refuses
   * ballots here exactly as a real homeserver would. Modelling this is the only
   * way a missing power-level override fails in tests rather than in production.
   */
  powerLevels: PowerLevels;
  clientFor(userId: string): MatrixClient;
}

const fakeEvent = (event: StoredEvent) => ({
  getType: () => event.type,
  getSender: () => event.sender,
  getStateKey: () => event.stateKey ?? null,
  getContent: () => event.content,
  getId: () => event.eventId,
  getTs: () => event.ts ?? 0,
});

export const createFakeHomeserver = (roomId = "!board:example.org"): FakeHomeserver => {
  /** `${type}|${stateKey}` → content + stamp. Shared by every client. */
  const roomState = new Map<string, { content: unknown; ts: number }>();
  /** userId → type → content. Partitioned; this is the privacy boundary. */
  const accountData = new Map<string, Map<string, unknown>>();
  const timeline: StoredEvent[] = [];
  const listeners = new Set<() => void>();
  // One monotonic stamp for state and timeline alike — see StoredEvent.ts.
  let eventClock = 0;

  const world: FakeHomeserver = {
    roomId,
    members: [],
    // Matrix defaults: ordinary members at 0, state events requiring 50.
    powerLevels: { users: {}, events: {}, users_default: 0, state_default: 50 },
    clientFor(userId: string): MatrixClient {
      const ownAccountData = (): Map<string, unknown> => {
        const existing = accountData.get(userId);
        if (existing) return existing;
        const fresh = new Map<string, unknown>();
        accountData.set(userId, fresh);
        return fresh;
      };

      const room = {
        roomId,
        getLiveTimeline: () => ({
          getEvents: () => timeline.map(fakeEvent),
          // The store reads state via getLiveTimeline().getState(FORWARDS);
          // `currentState` is deprecated in matrix-js-sdk.
          getState: () => ({
            getStateEvents: (type: string, stateKey?: string) => {
              // Power levels are served from the live object so the store reads
              // the same permissions the write path enforces.
              if (type === "m.room.power_levels") {
                const event = fakeEvent({
                  type,
                  stateKey: "",
                  sender: "@server:example.org",
                  content: world.powerLevels,
                });
                return stateKey === undefined ? [event] : event;
              }
              // Mirrors the SDK's overload: with a state key, one event or
              // null; without, every event of that type.
              if (stateKey !== undefined) {
                const stored = roomState.get(`${type}|${stateKey}`);
                return stored === undefined
                  ? null
                  : fakeEvent({
                      type,
                      stateKey,
                      sender: "@server:example.org",
                      content: stored.content,
                      ts: stored.ts,
                    });
              }
              return [...roomState.entries()]
                .filter(([composite]) => composite.startsWith(`${type}|`))
                .map(([composite, stored]) =>
                  fakeEvent({
                    type,
                    stateKey: composite.slice(type.length + 1),
                    sender: "@server:example.org",
                    content: stored.content,
                    ts: stored.ts,
                  }),
                );
            },
          }),
        }),
        getJoinedMembers: () => world.members.map((id) => ({ userId: id })),
        getAccountData: (type: string) => {
          const content = ownAccountData().get(type);
          return content === undefined ? undefined : fakeEvent({ type, sender: userId, content });
        },
      };

      const client = {
        getUserId: () => userId,
        getRoom: (id: string) => (id === roomId ? room : null),
        sendStateEvent: (_id: string, type: string, content: unknown, stateKey: string) => {
          // Matrix auth rule: a state key beginning with `@` may only be
          // written by that user. Modelled here so a bug that writes another
          // voter's ballot fails in tests exactly as it would against a real
          // homeserver, rather than passing and shipping.
          if (stateKey.startsWith("@") && stateKey !== userId) {
            return Promise.reject(
              new Error(`M_FORBIDDEN: ${userId} cannot set state_key ${stateKey}`),
            );
          }
          // Power level is a SEPARATE gate from the state-key rule: one governs
          // who a ballot may be attributed to, the other whether this user may
          // write state at all.
          const pl = world.powerLevels;
          const required = pl.events[type] ?? pl.state_default;
          const mine = pl.users[userId] ?? pl.users_default;
          if (mine < required) {
            return Promise.reject(
              new Error(`M_FORBIDDEN: ${userId} (PL ${String(mine)}) cannot send ${type}`),
            );
          }
          eventClock += 1;
          roomState.set(`${type}|${stateKey}`, { content, ts: eventClock });
          // Emitted to every client, which is what makes a state write public.
          for (const listener of listeners) listener();
          return Promise.resolve({ event_id: `$state-${String(eventClock)}` });
        },
        setRoomAccountData: (_id: string, type: string, content: unknown) => {
          // Deliberately does NOT notify. Account data is private, and an
          // emission here would tell the room that this user just wrote a draft.
          ownAccountData().set(type, content);
          return Promise.resolve({});
        },
        sendEvent: (_id: string, type: string, content: unknown) => {
          eventClock += 1;
          const eventId = `$msg-${String(eventClock)}`;
          timeline.push({ type, sender: userId, content, eventId, ts: eventClock });
          return Promise.resolve({ event_id: eventId });
        },
        // Only the state-change signal, matched against the REAL SDK enum. The
        // fake used to take any key at all (and referenced the enum in a `void`
        // statement to keep the import alive), which meant the subscribe tests
        // held the store to nothing: `client.on("anything", h)` would have
        // passed them. It matters now that the store registers with a
        // hand-written copy of this key rather than the enum itself — see
        // sdk-constants.ts — so this is what turns that copy from an assertion
        // into a property the ceremony tests exercise end to end.
        on: (event: unknown, handler: () => void) => {
          if (event === RoomStateEvent.Events) listeners.add(handler);
          return client;
        },
        off: (event: unknown, handler: () => void) => {
          if (event === RoomStateEvent.Events) listeners.delete(handler);
          return client;
        },
      };
      return client as unknown as MatrixClient;
    },
  };
  return world;
};
