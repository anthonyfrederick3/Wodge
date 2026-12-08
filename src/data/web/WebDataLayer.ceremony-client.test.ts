/* eslint-disable @typescript-eslint/require-await
   -- The stubbed SDK methods are deliberately async without awaits, matching
   -- the real SDK shape (same as WebDataLayer.test.ts). */

import { describe, it, expect, vi } from "vitest";
import { AutoDiscoveryAction, type MatrixClient } from "matrix-js-sdk";
import {
  type CreateClientFn,
  type DiscoverFn,
  type LoginFlowsFn,
  WebDataLayer,
} from "./WebDataLayer";

/**
 * The ceremony seam: `ceremonyClient()` hands the LIVE client to the ceremony
 * wiring and nothing else. The property worth pinning is its lifecycle — null
 * while signed out on either side of a session, the real client during one —
 * because the wiring's probe treats null as "no ceremonies here", and a
 * client outliving its session would let ceremony writes ride a retired
 * login.
 */

function stubClient(overrides: Partial<MatrixClient> = {}): MatrixClient {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const base = {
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
  };
  return base as unknown as MatrixClient;
}

const harness = () => {
  const tempClient = stubClient();
  const authClient = stubClient();
  const createClient: CreateClientFn = vi
    .fn()
    .mockImplementationOnce(() => tempClient)
    .mockImplementationOnce(() => authClient);
  const discover: DiscoverFn = async () => ({
    "m.homeserver": { state: AutoDiscoveryAction.SUCCESS, base_url: "https://matrix.org" },
  });
  const loginFlows: LoginFlowsFn = async () => ({ flows: [{ type: "m.login.password" }] });
  const layer = new WebDataLayer({ createClient, discoverHomeserver: discover, loginFlows });
  return { layer, authClient };
};

describe("WebDataLayer.ceremonyClient", () => {
  it("hands out no client while signed out", () => {
    const { layer } = harness();
    expect(layer.ceremonyClient()).toBeNull();
  });

  it("returns the live client once a session is established, and drops it on logout", async () => {
    const { layer, authClient } = harness();
    await layer.loginPassword("https://matrix.org", "alice", "correct");
    // The AUTHENTICATED client — not the temp client the token exchange used.
    expect(layer.ceremonyClient()).toBe(authClient);

    await layer.logout();
    expect(layer.ceremonyClient()).toBeNull();
  });
});
