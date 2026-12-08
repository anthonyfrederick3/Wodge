/* eslint-disable @typescript-eslint/require-await
   -- The stubbed SDK methods are deliberately async without awaits, matching
   -- the real SDK shape (same as the other WebDataLayer specs). */

import { describe, it, expect, vi } from "vitest";
import { AutoDiscoveryAction, type MatrixClient } from "matrix-js-sdk";
import {
  type CreateClientFn,
  type DiscoverFn,
  type LoginFlowsFn,
  WebDataLayer,
} from "./WebDataLayer";

/**
 * Login sets the display name to the localpart PLACEHOLDER and returns without a
 * sync (fast sign-in); a background `/profile` read then hydrates the real name.
 * These pin that hydration — and the admin-cleared case, where an empty profile
 * must fall back to the localpart, never a blank name.
 */
function stubClient(overrides: Partial<MatrixClient> = {}): MatrixClient {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    loginRequest: vi.fn(async () => ({
      access_token: "tok_abc",
      user_id: "@alice:matrix.org",
      device_id: "DEV1",
    })),
    logout: vi.fn(async () => ({})),
    startClient: vi.fn(async () => undefined),
    stopClient: vi.fn(),
    getRooms: vi.fn(() => []),
    getUserId: vi.fn(() => "@alice:matrix.org"),
    getUser: vi.fn(() => null),
    baseUrl: "https://matrix.org",
    on(this: unknown, event: string, handler: (...args: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set<(...args: unknown[]) => void>();
      set.add(handler);
      listeners.set(event, set);
      return this;
    },
    off(this: unknown, event: string, handler: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(handler);
      return this;
    },
    ...overrides,
  } as unknown as MatrixClient;
}

const harness = (authOverrides: Partial<MatrixClient>): WebDataLayer => {
  // Two clients: the throwaway used for the token exchange, then the
  // authenticated one establishSession keeps (and hydrateProfileName reads).
  const createClient: CreateClientFn = vi
    .fn()
    .mockImplementationOnce(() => stubClient())
    .mockImplementationOnce(() => stubClient(authOverrides));
  const discover: DiscoverFn = async () => ({
    "m.homeserver": { state: AutoDiscoveryAction.SUCCESS, base_url: "https://matrix.org" },
  });
  const loginFlows: LoginFlowsFn = async () => ({ flows: [{ type: "m.login.password" }] });
  return new WebDataLayer({ createClient, discoverHomeserver: discover, loginFlows });
};

describe("WebDataLayer profile-name hydration", () => {
  it("replaces the localpart placeholder with the real profile display name", async () => {
    const layer = harness({
      getProfileInfo: vi.fn(async () => ({ displayname: "Alice Agent" })),
    });

    const session = await layer.loginPassword("https://matrix.org", "alice", "correct");
    // The immediate return is the fast localpart placeholder.
    expect(session.displayName).toBe("alice");

    // The background /profile read replaces it.
    await vi.waitFor(async () => {
      expect((await layer.currentSession())?.displayName).toBe("Alice Agent");
    });
  });

  it("keeps the localpart when the profile has no name (e.g. admin-cleared)", async () => {
    // Gate the /profile response so we can prove the hydration ACTUALLY ran (the
    // session already holds the localpart, so a no-op would pass vacuously).
    let resolveProfile!: (v: { displayname: string }) => void;
    const getProfileInfo = vi.fn(
      () => new Promise<{ displayname: string }>((res) => (resolveProfile = res)),
    );
    const layer = harness({ getProfileInfo });

    const session = await layer.loginPassword("https://matrix.org", "alice", "correct");
    expect(session.displayName).toBe("alice");
    // Hydration was attempted against the signed-in user.
    await vi.waitFor(() => {
      expect(getProfileInfo).toHaveBeenCalledWith("@alice:matrix.org");
    });

    // The empty/cleared profile resolves → the name stays the localpart, never blank.
    resolveProfile({ displayname: "" });
    await vi.waitFor(async () => {
      expect((await layer.currentSession())?.displayName).toBe("alice");
    });
  });

  it("a rename during hydration wins over the stale profile response", async () => {
    // The race: setDisplayName is in flight when hydration replaces the session
    // object. Guarding on the session REFERENCE would drop the server-confirmed
    // rename; guarding on the client instance keeps it.
    let resolveProfile!: (v: { displayname: string }) => void;
    let resolveSet!: () => void;
    const layer = harness({
      getProfileInfo: vi.fn(
        () => new Promise<{ displayname: string }>((r) => (resolveProfile = r)),
      ),
      setDisplayName: vi.fn(
        () =>
          new Promise<Record<string, never>>((r) => {
            resolveSet = () => {
              r({});
            };
          }),
      ),
    });
    await layer.loginPassword("https://matrix.org", "alice", "correct");

    // User renames while the /profile read is still pending.
    const renaming = layer.setDisplayName("Chosen");
    // Hydration resolves FIRST and swaps the session object (localpart → old name).
    resolveProfile({ displayname: "Old Profile" });
    await vi.waitFor(async () => {
      expect((await layer.currentSession())?.displayName).toBe("Old Profile");
    });
    // The rename's server call now returns — it must still land, not be dropped
    // because hydration replaced the session underneath it.
    resolveSet();
    await renaming;
    expect((await layer.currentSession())?.displayName).toBe("Chosen");
  });
});
