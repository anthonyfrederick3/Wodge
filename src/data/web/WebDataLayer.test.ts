/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/only-throw-error
   -- The stubbed SDK methods are deliberately async without awaits (matching
   -- the real SDK shape) and throw arbitrary shapes that mimic MatrixError. */

import { describe, it, expect, vi } from "vitest";
import {
  AutoDiscoveryAction,
  ClientEvent,
  MemoryStore,
  type LoginResponse,
  type MatrixClient,
} from "matrix-js-sdk";
import { DataLayerError } from "../errors";
import {
  type CreateClientFn,
  type DiscoverFn,
  type LoginFlowsFn,
  WebDataLayer,
} from "./WebDataLayer";

/**
 * Build a minimal `MatrixClient` stub. Only the methods the WebDataLayer
 * touches need to be present; structural typing handles the rest.
 *
 * The stub also implements `on`/`off` so the SDK-event bridge wired by
 * `wireSdkEvents` (attached in loginPassword) can register listeners
 * without crashing. Tests that need to drive the event stream do so via
 * `_emit` — not part of the real SDK; clearly prefixed.
 */
type EmitterStub = MatrixClient & {
  _emit: (event: string, ...args: unknown[]) => void;
  _listenerCount: (event: string) => number;
};

function stubClient(overrides: Partial<MatrixClient> = {}): EmitterStub {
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
    _emit(event: string, ...args: unknown[]) {
      const set = listeners.get(event);
      if (!set) return;
      for (const h of set) h(...args);
    },
    _listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
    ...overrides,
  };
  return base as unknown as EmitterStub;
}

function harness(
  opts: {
    loginResponse?: Partial<LoginResponse>;
    loginThrows?: unknown;
    logoutThrows?: unknown;
    discover?: DiscoverFn;
    loginFlows?: LoginFlowsFn;
  } = {},
) {
  const tempClient = stubClient({
    loginRequest: vi.fn(async () => {
      if (opts.loginThrows !== undefined) throw opts.loginThrows;
      return {
        access_token: "tok_abc",
        user_id: "@alice:matrix.org",
        device_id: "DEV1",
        ...(opts.loginResponse ?? {}),
      };
    }) as unknown as MatrixClient["loginRequest"],
  });
  const logoutMock = vi.fn(async () => {
    if (opts.logoutThrows !== undefined) throw opts.logoutThrows;
    return {};
  });
  const authClient = stubClient({ logout: logoutMock as unknown as MatrixClient["logout"] });

  const createClient: CreateClientFn = vi
    .fn()
    .mockImplementationOnce(() => tempClient)
    .mockImplementationOnce(() => authClient);

  const discover: DiscoverFn =
    opts.discover ??
    (async () => ({
      "m.homeserver": { state: AutoDiscoveryAction.SUCCESS, base_url: "https://matrix.org" },
    }));

  // Default flows probe: a password-only server (the pre-probe behavior tests assume).
  const loginFlows: LoginFlowsFn =
    opts.loginFlows ?? (async () => ({ flows: [{ type: "m.login.password" }] }));

  const layer = new WebDataLayer({ createClient, discoverHomeserver: discover, loginFlows });
  return { layer, tempClient, authClient, createClient, discover, logoutMock };
}

describe("WebDataLayer — discoverHomeserver", () => {
  it("returns the discovered base URL on success", async () => {
    const { layer } = harness({
      discover: async () => ({
        "m.homeserver": {
          state: AutoDiscoveryAction.SUCCESS,
          base_url: "https://chat.agency.gov",
        },
      }),
    });
    const info = await layer.discoverHomeserver("agency.gov");
    expect(info.url).toBe("https://chat.agency.gov");
    expect(info.supportsPassword).toBe(true);
  });

  it("parses a Matrix user id into a domain for discovery", async () => {
    const discover: DiscoverFn = vi.fn(async () => ({
      "m.homeserver": { state: AutoDiscoveryAction.SUCCESS, base_url: "https://matrix.org" },
    }));
    const { layer } = harness({ discover });
    await layer.discoverHomeserver("@alice:matrix.org");
    expect(discover).toHaveBeenCalledWith("matrix.org");
  });

  it("parses a URL into a hostname for discovery", async () => {
    const discover: DiscoverFn = vi.fn(async () => ({
      "m.homeserver": { state: AutoDiscoveryAction.SUCCESS, base_url: "https://matrix.org" },
    }));
    const { layer } = harness({ discover });
    await layer.discoverHomeserver("https://matrix.org/some/path");
    expect(discover).toHaveBeenCalledWith("matrix.org");
  });

  it("reports SSO support + identity providers from the server's real login flows", async () => {
    // The auth UI gates its SSO button on supportsSso, so this must be PROBED,
    // never a hardcoded default (audit-8 P1: false-by-default hid SSO on every
    // deployment with working discovery).
    const loginFlows: LoginFlowsFn = vi.fn(async () => ({
      flows: [
        { type: "m.login.password" },
        {
          type: "m.login.sso",
          identity_providers: [
            { id: "oidc-keycloak", name: "Agency SSO" },
            { id: "", name: "malformed-dropped" },
          ],
        },
      ],
    }));
    const { layer } = harness({ loginFlows });
    const info = await layer.discoverHomeserver("agency.gov");
    expect(loginFlows).toHaveBeenCalledWith("https://matrix.org");
    expect(info.supportsSso).toBe(true);
    expect(info.supportsPassword).toBe(true);
    expect(info.ssoIdentityProviders).toEqual([{ id: "oidc-keycloak", name: "Agency SSO" }]);
  });

  it("reports supportsSso false only when the probed flows really lack m.login.sso", async () => {
    const { layer } = harness({
      loginFlows: async () => ({ flows: [{ type: "m.login.password" }] }),
    });
    const info = await layer.discoverHomeserver("agency.gov");
    expect(info.supportsSso).toBe(false);
    expect(info.ssoIdentityProviders).toEqual([]);
  });

  it("rejects with NetworkError when the flows probe fails (never guesses capabilities)", async () => {
    // A successful ServerInfoDTO must carry probed data — on probe failure the
    // discovery THROWS so the UI's SSO gate fails open to the deployment config.
    const { layer } = harness({
      loginFlows: async () => {
        throw new Error("blocked by proxy");
      },
    });
    await expect(layer.discoverHomeserver("agency.gov")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "NetworkError",
    );
  });

  it("rejects with NetworkError when discovery throws", async () => {
    const { layer } = harness({
      discover: async () => {
        throw new Error("DNS failure");
      },
    });
    await expect(layer.discoverHomeserver("matrix.org")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "NetworkError",
    );
  });

  it("rejects with NotFound when no homeserver is discoverable", async () => {
    const { layer } = harness({
      discover: async () => ({
        "m.homeserver": { state: AutoDiscoveryAction.FAIL_PROMPT },
      }),
    });
    await expect(layer.discoverHomeserver("missing.example")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "NotFound",
    );
  });

  it("rejects with InvalidInput when the host string is empty", async () => {
    const { layer } = harness();
    await expect(layer.discoverHomeserver("   ")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "InvalidInput",
    );
  });

  it("rejects with InvalidInput when the host is a malformed URL", async () => {
    const { layer } = harness();
    await expect(layer.discoverHomeserver("https://not valid url")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "InvalidInput",
    );
  });

  it("rejects with InvalidInput when a @user id has no domain part", async () => {
    const { layer } = harness();
    await expect(layer.discoverHomeserver("@alice:")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "InvalidInput",
    );
  });

  it("rejects with NotFound when the discovery payload has no m.homeserver entry", async () => {
    const { layer } = harness({
      discover: async () => ({}),
    });
    await expect(layer.discoverHomeserver("matrix.org")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "NotFound",
    );
  });
});

describe("WebDataLayer — registerAccount", () => {
  const challenge = (stages: string[]) => ({
    httpStatus: 401,
    data: { session: "S1", flows: [{ stages }] },
  });
  const register = (registerRequest: ReturnType<typeof vi.fn>) => {
    const client = stubClient({
      registerRequest: registerRequest as unknown as MatrixClient["registerRequest"],
    });
    return new WebDataLayer({ createClient: () => client }).registerAccount(
      "https://matrix.org",
      "alice",
      "long enough",
    );
  };

  it("answers the open-registration challenge without signing in", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(challenge(["m.login.dummy"]))
      .mockResolvedValueOnce({ user_id: "@alice:matrix.org" });
    await register(request);
    expect(request).toHaveBeenLastCalledWith({
      username: "alice",
      password: "long enough",
      inhibit_login: true,
      auth: { type: "m.login.dummy", session: "S1" },
    });
  });

  it.each([
    ["Forbidden", challenge(["m.login.registration_token"])],
    ["Forbidden", { httpStatus: 403, errcode: "M_FORBIDDEN" }],
    ["Conflict", { httpStatus: 400, errcode: "M_USER_IN_USE" }],
    ["InvalidInput", { httpStatus: 400, errcode: "M_INVALID_USERNAME" }],
    ["InvalidInput", { httpStatus: 400, errcode: "M_WEAK_PASSWORD" }],
    ["RateLimited", { httpStatus: 429, errcode: "M_LIMIT_EXCEEDED" }],
    ["NetworkError", new TypeError("Failed to fetch")],
    ["ServerError", { httpStatus: 500, errcode: "M_UNKNOWN" }],
  ])("rejects with %s for %o", async (code, failure) => {
    const request = vi.fn().mockRejectedValue(failure);
    await expect(register(request)).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === code,
    );
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("WebDataLayer — loginPassword", () => {
  it("rejects with InvalidInput when credentials are empty", async () => {
    const { layer } = harness();
    await expect(layer.loginPassword("https://matrix.org", "", "x")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "InvalidInput",
    );
    await expect(layer.loginPassword("https://matrix.org", "alice", "")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "InvalidInput",
    );
  });

  it("rejects with InvalidInput when the server URL is malformed", async () => {
    const { layer } = harness();
    await expect(
      layer.loginPassword("ht tp://bad url", "@alice:matrix.org", "x"),
    ).rejects.toSatisfy((err) => DataLayerError.is(err) && err.code === "InvalidInput");
  });

  it("returns a SessionDTO on successful login and stores it", async () => {
    const { layer } = harness();
    const session = await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    expect(session.userId).toBe("@alice:matrix.org");
    expect(session.deviceId).toBe("DEV1");
    await expect(layer.currentSession()).resolves.toEqual(session);
  });

  it("builds both SDK clients with an own in-memory store (no localStorage, IL-4)", async () => {
    const { layer, createClient } = harness();
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    // The SDK default store passes globalThis.localStorage, persisting
    // FILTER_SYNC_<mxid> (the user's MXID in the key) at rest across reload +
    // logout. Both the temp (login) and authed clients must use our own
    // MemoryStore so the store stays heap-only.
    const calls = vi.mocked(createClient).mock.calls;
    expect(calls).toHaveLength(2);
    for (const [opts] of calls) {
      expect(opts.store).toBeInstanceOf(MemoryStore);
    }
  });

  it("translates M_FORBIDDEN into NotAuthenticated", async () => {
    const { layer } = harness({ loginThrows: { errcode: "M_FORBIDDEN", message: "no" } });
    await expect(
      layer.loginPassword("https://matrix.org", "@alice:matrix.org", "wrong"),
    ).rejects.toSatisfy((err) => DataLayerError.is(err) && err.code === "NotAuthenticated");
  });

  it("translates M_LIMIT_EXCEEDED into RateLimited (recoverable)", async () => {
    const { layer } = harness({
      loginThrows: { errcode: "M_LIMIT_EXCEEDED", message: "slow down" },
    });
    await expect(
      layer.loginPassword("https://matrix.org", "@alice:matrix.org", "x"),
    ).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "RateLimited" && err.recoverable,
    );
  });

  it("translates M_USER_IN_USE into Conflict", async () => {
    const { layer } = harness({ loginThrows: { errcode: "M_USER_IN_USE" } });
    await expect(
      layer.loginPassword("https://matrix.org", "@alice:matrix.org", "x"),
    ).rejects.toSatisfy((err) => DataLayerError.is(err) && err.code === "Conflict");
  });

  it("falls back to ServerError for unknown errcodes", async () => {
    const { layer } = harness({
      loginThrows: { errcode: "M_WEIRD_NEW_ERROR", message: "?" },
    });
    await expect(
      layer.loginPassword("https://matrix.org", "@alice:matrix.org", "x"),
    ).rejects.toSatisfy((err) => DataLayerError.is(err) && err.code === "ServerError");
  });

  it("classifies a connection-shaped no-errcode failure as NetworkError (recoverable)", async () => {
    const { layer } = harness({ loginThrows: new Error("connection reset by peer") });
    await expect(
      layer.loginPassword("https://matrix.org", "@alice:matrix.org", "x"),
    ).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "NetworkError" && err.recoverable,
    );
  });

  it("classifies a TypeError (browser fetch failure) as NetworkError", async () => {
    const { layer } = harness({ loginThrows: new TypeError("Failed to fetch") });
    await expect(
      layer.loginPassword("https://matrix.org", "@alice:matrix.org", "x"),
    ).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "NetworkError" && err.recoverable,
    );
  });

  it("falls back to ServerError when the no-errcode failure isn't network-shaped", async () => {
    const { layer } = harness({ loginThrows: new Error("something unexpected happened") });
    await expect(
      layer.loginPassword("https://matrix.org", "@alice:matrix.org", "x"),
    ).rejects.toSatisfy((err) => DataLayerError.is(err) && err.code === "ServerError");
  });
});

describe("WebDataLayer — SSO login", () => {
  it("loginSsoStart returns the homeserver SSO redirect URL + a state nonce", async () => {
    const { layer } = harness();
    const flow = await layer.loginSsoStart("https://matrix.org");

    expect(flow.state).toBeTruthy();
    expect(flow.authorizeUrl).toContain("https://matrix.org/_matrix/client/v3/login/sso/redirect");
    // The callback (carrying our state) is handed to the homeserver as redirectUrl.
    expect(flow.authorizeUrl).toContain("redirectUrl=");
    expect(decodeURIComponent(flow.authorizeUrl)).toContain(`state=${flow.state}`);
  });

  it("exchanges the loginToken via m.login.token and establishes a session", async () => {
    const { layer } = harness();
    const flow = await layer.loginSsoStart("https://matrix.org");

    // Establishing a session proves the loginToken was exchanged (establishSession
    // only runs after a successful m.login.token request).
    const session = await layer.loginSsoComplete(flow.state, "logintoken-xyz");

    expect(session.userId).toBe("@alice:matrix.org");
    expect(await layer.currentSession()).not.toBeNull();
  });

  it("rejects a state that doesn't match the start nonce (CSRF guard)", async () => {
    const { layer } = harness();
    await layer.loginSsoStart("https://matrix.org");
    await expect(layer.loginSsoComplete("not-the-state", "tok")).rejects.toMatchObject({
      code: "InvalidInput",
    });
  });

  it("rejects completing when no SSO sign-in is pending", async () => {
    const { layer } = harness();
    await expect(layer.loginSsoComplete("anything", "tok")).rejects.toMatchObject({
      code: "InvalidInput",
    });
  });

  it("a successful password login invalidates a pending SSO attempt (no late swap)", async () => {
    const { layer } = harness();
    const flow = await layer.loginSsoStart("https://matrix.org");
    // A password login lands while the SSO popup is still open.
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    // The popup completing afterwards can't replace the password session.
    await expect(layer.loginSsoComplete(flow.state, "tok")).rejects.toMatchObject({
      code: "InvalidInput",
    });
  });

  it("retires the previous sync client when a second login establishes a session", async () => {
    const stopFirst = vi.fn();
    const createClient: CreateClientFn = vi
      .fn()
      .mockImplementationOnce(() => stubClient()) // login #1 temp
      .mockImplementationOnce(() =>
        stubClient({ stopClient: stopFirst as unknown as MatrixClient["stopClient"] }),
      ) // login #1 authed
      .mockImplementationOnce(() => stubClient()) // login #2 temp
      .mockImplementationOnce(() => stubClient()); // login #2 authed
    const layer = new WebDataLayer({
      createClient,
      discoverHomeserver: async () => ({
        "m.homeserver": { state: AutoDiscoveryAction.SUCCESS, base_url: "https://matrix.org" },
      }),
    });

    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    // The first session's sync client was stopped before the second replaced it.
    expect(stopFirst).toHaveBeenCalled();
  });

  it("abandons an SSO completion if a session is established during its token exchange", async () => {
    // SSO temp client whose token exchange we hold open mid-flight.
    let resolveToken!: (r: LoginResponse) => void;
    const ssoTemp = stubClient({
      loginRequest: vi.fn(
        () =>
          new Promise<LoginResponse>((res) => {
            resolveToken = res;
          }),
      ) as unknown as MatrixClient["loginRequest"],
    });
    const pwTemp = stubClient({
      loginRequest: vi.fn(async () => ({
        access_token: "p",
        user_id: "@pw:matrix.org",
        device_id: "D",
      })) as unknown as MatrixClient["loginRequest"],
    });
    // The abandoned SSO login's token must be revoked server-side.
    const revokeLogout = vi.fn(async () => ({}));
    const createClient: CreateClientFn = vi
      .fn()
      .mockImplementationOnce(() => ssoTemp) // SSO token exchange (stalls)
      .mockImplementationOnce(() => pwTemp) // password temp
      .mockImplementationOnce(() => stubClient()) // password authed (establishes)
      .mockImplementationOnce(() =>
        stubClient({ logout: revokeLogout as unknown as MatrixClient["logout"] }),
      ); // revoke client for the abandoned SSO token
    const layer = new WebDataLayer({
      createClient,
      discoverHomeserver: async () => ({
        "m.homeserver": { state: AutoDiscoveryAction.SUCCESS, base_url: "https://matrix.org" },
      }),
    });

    const flow = await layer.loginSsoStart("https://matrix.org");
    // Begin SSO completion; it stalls awaiting the token exchange.
    const ssoOutcome = layer.loginSsoComplete(flow.state, "tok").then(
      () => "resolved" as const,
      (e: unknown) => e,
    );
    await Promise.resolve();
    // A password login completes + establishes a session in the meantime.
    await layer.loginPassword("https://matrix.org", "@pw:matrix.org", "secret");
    // Now let the stale SSO token exchange finish.
    resolveToken({ access_token: "s", user_id: "@sso:matrix.org", device_id: "D2" });
    const outcome = await ssoOutcome;

    // The stale SSO completion was abandoned, not allowed to replace the session,
    // and its just-issued token was revoked (no leaked device).
    expect(DataLayerError.is(outcome)).toBe(true);
    expect(revokeLogout).toHaveBeenCalled();
    const session = await layer.currentSession();
    expect(session?.userId).toBe("@pw:matrix.org");
  });

  it("a login awaiting its token exchange establishes nothing after a logout (and revokes)", async () => {
    let resolveToken!: (r: LoginResponse) => void;
    const temp = stubClient({
      loginRequest: vi.fn(
        () =>
          new Promise<LoginResponse>((res) => {
            resolveToken = res;
          }),
      ) as unknown as MatrixClient["loginRequest"],
    });
    const revokeLogout = vi.fn(async () => ({}));
    const createClient: CreateClientFn = vi
      .fn()
      .mockImplementationOnce(() => temp) // password loginRequest (stalls)
      .mockImplementationOnce(() =>
        stubClient({ logout: revokeLogout as unknown as MatrixClient["logout"] }),
      ); // revoke client for the abandoned login
    const layer = new WebDataLayer({
      createClient,
      discoverHomeserver: async () => ({
        "m.homeserver": { state: AutoDiscoveryAction.SUCCESS, base_url: "https://matrix.org" },
      }),
    });

    const outcome = layer.loginPassword("https://matrix.org", "@a:matrix.org", "secret").then(
      () => "resolved" as const,
      (e: unknown) => e,
    );
    await Promise.resolve();
    // Sign out while the login is still awaiting its token exchange.
    await layer.logout();
    resolveToken({ access_token: "t", user_id: "@a:matrix.org", device_id: "D" });

    expect(DataLayerError.is(await outcome)).toBe(true);
    expect(revokeLogout).toHaveBeenCalled();
    expect(await layer.currentSession()).toBeNull();
  });

  it("two concurrent logins finishing in the same tick — only one establishes", async () => {
    // Both exchanges are held open, then resolved together, so both resume from
    // their await in the same tick. The check-and-claim must be atomic: the first
    // to resume establishes; the second sees the bumped generation and abandons.
    let resolveA!: (r: LoginResponse) => void;
    let resolveB!: (r: LoginResponse) => void;
    const tempA = stubClient({
      loginRequest: vi.fn(
        () =>
          new Promise<LoginResponse>((r) => {
            resolveA = r;
          }),
      ) as unknown as MatrixClient["loginRequest"],
    });
    const tempB = stubClient({
      loginRequest: vi.fn(
        () =>
          new Promise<LoginResponse>((r) => {
            resolveB = r;
          }),
      ) as unknown as MatrixClient["loginRequest"],
    });
    const revokeB = vi.fn(async () => ({}));
    const createClient: CreateClientFn = vi
      .fn()
      .mockImplementationOnce(() => tempA) // A temp
      .mockImplementationOnce(() => tempB) // B temp
      .mockImplementationOnce(() => stubClient()) // A authed (establishes)
      .mockImplementationOnce(() =>
        stubClient({ logout: revokeB as unknown as MatrixClient["logout"] }),
      ); // B revoke
    const layer = new WebDataLayer({
      createClient,
      discoverHomeserver: async () => ({
        "m.homeserver": { state: AutoDiscoveryAction.SUCCESS, base_url: "https://matrix.org" },
      }),
    });

    const aOut = layer.loginPassword("https://matrix.org", "@a:matrix.org", "x").then(
      () => "a" as const,
      (e: unknown) => e,
    );
    const bOut = layer.loginPassword("https://matrix.org", "@b:matrix.org", "x").then(
      () => "b" as const,
      (e: unknown) => e,
    );
    // Resolve both exchanges together; A (queued first) resumes first.
    resolveA({ access_token: "a", user_id: "@a:matrix.org", device_id: "DA" });
    resolveB({ access_token: "b", user_id: "@b:matrix.org", device_id: "DB" });
    const [a, b] = await Promise.all([aOut, bOut]);

    // Exactly one established; the other was abandoned + revoked.
    expect(a).toBe("a");
    expect(DataLayerError.is(b)).toBe(true);
    expect(revokeB).toHaveBeenCalled();
    expect((await layer.currentSession())?.userId).toBe("@a:matrix.org");
  });

  it("a login that establishes during logout's server revoke is not clobbered", async () => {
    // The first session's server-side logout is held open; a new login lands
    // during that await. logout must not null the new session when it resumes.
    let resolveRevoke!: () => void;
    const firstAuth = stubClient({
      logout: vi.fn(
        () =>
          new Promise<void>((r) => {
            resolveRevoke = () => {
              r();
            };
          }),
      ) as unknown as MatrixClient["logout"],
    });
    const secondTemp = stubClient({
      loginRequest: vi.fn(async () => ({
        access_token: "n",
        user_id: "@new:matrix.org",
        device_id: "DN",
      })) as unknown as MatrixClient["loginRequest"],
    });
    const createClient: CreateClientFn = vi
      .fn()
      .mockImplementationOnce(() => stubClient()) // first login temp
      .mockImplementationOnce(() => firstAuth) // first login authed (its logout hangs)
      .mockImplementationOnce(() => secondTemp) // second login temp
      .mockImplementationOnce(() => stubClient()); // second login authed (establishes mid-revoke)
    const layer = new WebDataLayer({
      createClient,
      discoverHomeserver: async () => ({
        "m.homeserver": { state: AutoDiscoveryAction.SUCCESS, base_url: "https://matrix.org" },
      }),
    });

    await layer.loginPassword("https://matrix.org", "@first:matrix.org", "x");
    // logout clears local state synchronously, then awaits the (hanging) revoke.
    const logoutDone = layer.logout();
    await Promise.resolve();
    // A new login establishes while the revoke is still in flight.
    await layer.loginPassword("https://matrix.org", "@new:matrix.org", "secret");
    expect((await layer.currentSession())?.userId).toBe("@new:matrix.org");

    // Letting the old revoke finish must NOT clear the new session.
    resolveRevoke();
    await logoutDone;
    expect((await layer.currentSession())?.userId).toBe("@new:matrix.org");
  });
});

describe("WebDataLayer — currentSession + logout", () => {
  it("currentSession is null before any login", async () => {
    const { layer } = harness();
    await expect(layer.currentSession()).resolves.toBeNull();
  });

  it("logout clears the session and calls the SDK", async () => {
    const { layer, logoutMock } = harness();
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    await layer.logout();
    await expect(layer.currentSession()).resolves.toBeNull();
    expect(logoutMock).toHaveBeenCalledOnce();
  });

  it("logout swallows SDK errors so the UI flips immediately", async () => {
    const { layer } = harness({ logoutThrows: new Error("network gone") });
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    await expect(layer.logout()).resolves.toBeUndefined();
    await expect(layer.currentSession()).resolves.toBeNull();
  });

  it("logout is a no-op when never signed in", async () => {
    const { layer } = harness();
    await expect(layer.logout()).resolves.toBeUndefined();
  });
});

describe("WebDataLayer — listRooms", () => {
  function stubRoom(
    name: string,
    ts: number,
    opts: Partial<{ memberCount: number; membership: string; isSpace: boolean }> = {},
  ) {
    const state = {
      // A space needs a loaded m.room.create event for isSpace() to pass
      // (hasCreateEvent). Normal rooms report no state here.
      getStateEvents: (type: string) =>
        opts.isSpace === true && type === "m.room.create" ? {} : null,
    };
    // `on`/`off` are no-ops here. The SDK event bridge attaches per-room
    // listeners (RoomEvent.UnreadNotifications) at login, so every Room
    // the harness exposes via getRooms must accept on/off without
    // throwing. Tests in this file don't drive Room events; they only
    // exercise listRooms shape.
    return {
      roomId: `!${name}:server`,
      name,
      getJoinedMemberCount: () => opts.memberCount ?? 1,
      isSpaceRoom: () => opts.isSpace ?? false,
      getLastActiveTimestamp: () => ts,
      getLiveTimeline: () => ({ getState: () => state }),
      getMyMembership: () => opts.membership ?? "join",
      // The SDK bridge seeds the reaction cache from each room's loaded
      // reactions at attach; these stubs carry none.
      getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({ getEvents: () => [] }) }),
      findEventById: () => null,
      getAvatarUrl: () => null,
      on: () => undefined,
      off: () => undefined,
    } as unknown as never;
  }

  it("rejects with NotAuthenticated when no client is set", async () => {
    const { layer } = harness();
    await expect(layer.listRooms({})).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "NotAuthenticated",
    );
  });

  it("returns rooms sorted by lastActivityTs descending", async () => {
    const { layer, authClient } = harness();
    (authClient as unknown as { getRooms: () => unknown[] }).getRooms = () => [
      stubRoom("alpha", 100),
      stubRoom("beta", 300),
      stubRoom("gamma", 200),
    ];
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    const rooms = await layer.listRooms({});
    expect(rooms.map((r) => r.name)).toEqual(["beta", "gamma", "alpha"]);
  });

  it("excludes joined spaces from the room list (they belong in the space rail)", async () => {
    const { layer, authClient } = harness();
    (authClient as unknown as { getRooms: () => unknown[] }).getRooms = () => [
      stubRoom("general", 200),
      stubRoom("Engineering", 100, { isSpace: true }),
    ];
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    const rooms = await layer.listRooms({ isDm: false });
    expect(rooms.map((r) => r.name)).toEqual(["general"]);
  });

  it("omits rooms the current user has left", async () => {
    const { layer, authClient } = harness();
    (authClient as unknown as { getRooms: () => unknown[] }).getRooms = () => [
      stubRoom("demo", 300, { membership: "leave" }),
      stubRoom("demo dm", 200),
    ];
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    const rooms = await layer.listRooms({});
    expect(rooms.map((r) => r.name)).toEqual(["demo dm"]);
  });

  it("filters by case-insensitive name substring search", async () => {
    const { layer, authClient } = harness();
    (authClient as unknown as { getRooms: () => unknown[] }).getRooms = () => [
      stubRoom("Ops Planning", 100),
      stubRoom("Engineering", 200),
    ];
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    const rooms = await layer.listRooms({ search: "ops" });
    expect(rooms.map((r) => r.name)).toEqual(["Ops Planning"]);
  });

  it("rejects filter.spaceId with Unsupported (no silent unfiltered fallback)", async () => {
    const { layer } = harness();
    await expect(layer.listRooms({ spaceId: "!s:server" })).rejects.toSatisfy(
      (err) =>
        DataLayerError.is(err) && err.code === "Unsupported" && err.context?.field === "spaceId",
    );
  });
});

describe("WebDataLayer — getRoom + getTimeline", () => {
  /** Build a Room stub rich enough for both adapters. */
  function stubRoom(opts: {
    roomId: string;
    name?: string;
    joinRule?: string;
    historyVisibility?: string;
    events?: { id: string; sender: string; ts: number; body: string }[];
  }) {
    const stateEvents = new Map<string, unknown>();
    if (opts.joinRule !== undefined) {
      stateEvents.set("m.room.join_rules|", {
        getContent: () => ({ join_rule: opts.joinRule }),
      });
    }
    if (opts.historyVisibility !== undefined) {
      stateEvents.set("m.room.history_visibility|", {
        getContent: () => ({ history_visibility: opts.historyVisibility }),
      });
    }
    const state = {
      getStateEvents: (type: string, key = "") => stateEvents.get(`${type}|${key}`) ?? null,
    };
    const events = (opts.events ?? []).map((e) => ({
      getId: () => e.id,
      getSender: () => e.sender,
      getRoomId: () => opts.roomId,
      getType: () => "m.room.message",
      getTs: () => e.ts,
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.text", body: e.body }),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getTxnId: () => undefined,
      status: null,
      getServerAggregatedRelation: () => undefined,
    }));
    return {
      roomId: opts.roomId,
      name: opts.name ?? "Room",
      getJoinedMemberCount: () => 1,
      isSpaceRoom: () => false,
      getLastActiveTimestamp: () => 0,
      getLiveTimeline: () => ({
        getState: () => state,
        getEvents: () => events,
        // No backward history in these stubs — all events are already loaded.
        getPaginationToken: () => null,
      }),
      getAvatarUrl: () => null,
      getMember: () => null,
      on: () => undefined,
      off: () => undefined,
    } as unknown as never;
  }

  it("getRoom rejects with NotAuthenticated when no client is set", async () => {
    const { layer } = harness();
    await expect(layer.getRoom("!a:server")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "NotAuthenticated",
    );
  });

  it("getRoom rejects with NotFound when the room is not in the local store", async () => {
    const { layer, authClient } = harness();
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => null;
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    await expect(layer.getRoom("!missing:server")).rejects.toSatisfy(
      (err) =>
        DataLayerError.is(err) &&
        err.code === "NotFound" &&
        err.context?.roomId === "!missing:server",
    );
  });

  it("getRoom returns a RoomDetailDTO with the detail-only fields populated", async () => {
    const { layer, authClient } = harness();
    const room = stubRoom({
      roomId: "!detail:server",
      name: "Detail Room",
      joinRule: "public",
      historyVisibility: "world_readable",
    });
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => room;
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    const detail = await layer.getRoom("!detail:server");

    expect(detail.id).toBe("!detail:server");
    expect(detail.name).toBe("Detail Room");
    expect(detail.joinRule).toBe("public");
    expect(detail.historyVisibility).toBe("world_readable");
    expect(detail.spaceIds).toEqual([]);
  });

  it("getTimeline rejects with InvalidInput when limit is non-positive", async () => {
    const { layer } = harness();
    await expect(layer.getTimeline("!a:server", null, 0)).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "InvalidInput",
    );
  });

  it("getTimeline rejects with NotAuthenticated when no client is set", async () => {
    const { layer } = harness();
    await expect(layer.getTimeline("!a:server", null, 50)).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "NotAuthenticated",
    );
  });

  it("getTimeline rejects with NotFound when the room is unknown", async () => {
    const { layer, authClient } = harness();
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => null;
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    await expect(layer.getTimeline("!missing:server", null, 50)).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "NotFound",
    );
  });

  it("getTimeline returns events sorted ascending by ts; both cursors null for a fully-loaded small room", async () => {
    const { layer, authClient } = harness();
    const room = stubRoom({
      roomId: "!t:server",
      events: [
        { id: "$3", sender: "@a:s", ts: 300, body: "third" },
        { id: "$1", sender: "@a:s", ts: 100, body: "first" },
        { id: "$2", sender: "@a:s", ts: 200, body: "second" },
      ],
    });
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => room;
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    const tl = await layer.getTimeline("!t:server", null, 50);

    expect(tl.roomId).toBe("!t:server");
    expect(tl.events.map((e) => e.id)).toEqual(["$1", "$2", "$3"]);
    expect(tl.prevCursor).toBeNull();
    expect(tl.nextCursor).toBeNull();
  });

  it("getTimeline applies the `before` cursor by slicing events older than it", async () => {
    const { layer, authClient } = harness();
    const room = stubRoom({
      roomId: "!t:server",
      events: [
        { id: "$1", sender: "@a:s", ts: 100, body: "first" },
        { id: "$2", sender: "@a:s", ts: 200, body: "second" },
        { id: "$3", sender: "@a:s", ts: 300, body: "third" },
      ],
    });
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => room;
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    const tl = await layer.getTimeline("!t:server", "$3", 50);
    // before "$3" means everything strictly older.
    expect(tl.events.map((e) => e.id)).toEqual(["$1", "$2"]);
  });

  it("getTimeline returns the most recent N events when limit is smaller than total", async () => {
    const { layer, authClient } = harness();
    const room = stubRoom({
      roomId: "!t:server",
      events: [
        { id: "$1", sender: "@a:s", ts: 100, body: "first" },
        { id: "$2", sender: "@a:s", ts: 200, body: "second" },
        { id: "$3", sender: "@a:s", ts: 300, body: "third" },
        { id: "$4", sender: "@a:s", ts: 400, body: "fourth" },
      ],
    });
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => room;
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    const tl = await layer.getTimeline("!t:server", null, 2);
    expect(tl.events.map((e) => e.id)).toEqual(["$3", "$4"]);
  });
});

describe("WebDataLayer — sendMessage", () => {
  it("rejects with InvalidInput when txnId is empty", async () => {
    const { layer } = harness();
    await expect(layer.sendMessage("!a:s", { kind: "text", plain: "hi" }, "")).rejects.toSatisfy(
      (err) => DataLayerError.is(err) && err.code === "InvalidInput",
    );
  });

  it("rejects with InvalidInput when content body is empty / whitespace", async () => {
    const { layer } = harness();
    await expect(
      layer.sendMessage("!a:s", { kind: "text", plain: "   " }, "txn-1"),
    ).rejects.toSatisfy(
      (err) =>
        DataLayerError.is(err) && err.code === "InvalidInput" && /empty message/i.test(err.message),
    );
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const { layer } = harness();
    await expect(
      layer.sendMessage("!a:s", { kind: "text", plain: "hi" }, "txn-1"),
    ).rejects.toSatisfy((err) => DataLayerError.is(err) && err.code === "NotAuthenticated");
  });

  it("rejects with NotFound when the room is unknown", async () => {
    const { layer, authClient } = harness();
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => null;
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    await expect(
      layer.sendMessage("!missing:s", { kind: "text", plain: "hi" }, "txn-1"),
    ).rejects.toSatisfy(
      (err) =>
        DataLayerError.is(err) && err.code === "NotFound" && err.context?.roomId === "!missing:s",
    );
  });

  it("calls client.sendMessage with the plain-only content shape (never formatted_body/HTML)", async () => {
    const { layer, authClient } = harness();
    const sendMessage = vi.fn(async () => ({ event_id: "$evt:s" }));
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => ({});
    (authClient as unknown as { sendMessage: typeof sendMessage }).sendMessage = sendMessage;
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    await layer.sendMessage("!r:s", { kind: "text", plain: "hello" }, "txn-1");

    // Exact match: no `format`/`formatted_body` keys — we never send HTML.
    expect(sendMessage).toHaveBeenCalledWith("!r:s", { msgtype: "m.text", body: "hello" }, "txn-1");
  });

  it("returns a pending optimistic EventDTO with the local: id, status=pending, and txnId echo (contract: data-layer.ts:80–86)", async () => {
    const { layer, authClient } = harness();
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => ({});
    // SDK send call resolves async; the layer should return BEFORE this
    // resolves, with status=pending. We deliberately never let it resolve
    // here so the test can't accidentally pass on a synchronous await.
    (authClient as unknown as { sendMessage: () => Promise<unknown> }).sendMessage = () =>
      new Promise(() => undefined);
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    const dto = await layer.sendMessage("!r:s", { kind: "text", plain: "yo" }, "txn-yo");

    expect(dto.id).toBe("local:txn-yo");
    expect(dto.status).toBe("pending");
    expect(dto.txnId).toBe("txn-yo");
    expect(dto.senderId).toBe("@alice:matrix.org");
    expect(dto.content).toEqual({ kind: "text", plain: "yo" });
  });

  it("does not surface SDK failures through sendMessage's return promise (they surface via timeline.event)", async () => {
    // Per the optimistic contract, post-validation SDK errors reach
    // consumers through LocalEchoUpdated → timeline.event { status: "failed" },
    // not as a rejection of sendMessage's own promise. The same is true
    // for M_FORBIDDEN / M_LIMIT_EXCEEDED / M_TOO_LARGE / NetworkError —
    // all the cases the old translator covered. The single case here
    // pins the contract; the per-errcode classification (if/when it
    // lands) belongs in eventToDto's failure mapping.
    const { layer, authClient } = harness();
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => ({});
    (authClient as unknown as { sendMessage: () => Promise<unknown> }).sendMessage = async () => {
      throw { errcode: "M_FORBIDDEN", message: "no" };
    };
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    // Must resolve with a pending DTO, NOT reject.
    const dto = await layer.sendMessage("!r:s", { kind: "text", plain: "hi" }, "txn-fail");
    expect(dto.status).toBe("pending");
    expect(dto.txnId).toBe("txn-fail");
  });

  it("returns immediately without awaiting the SDK round trip", async () => {
    // Regression cover for the previous "await client.sendMessage" bug:
    // sendMessage's own promise must resolve even while the SDK call is
    // still in flight. We start a never-resolving SDK promise and assert
    // the layer's call resolves anyway.
    const { layer, authClient } = harness();
    (authClient as unknown as { getRoom: (id: string) => unknown }).getRoom = () => ({});
    let sdkCalled = false;
    (authClient as unknown as { sendMessage: () => Promise<unknown> }).sendMessage = () => {
      sdkCalled = true;
      return new Promise(() => undefined); // never resolves
    };
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    const dto = await layer.sendMessage("!r:s", { kind: "text", plain: "hi" }, "txn-fire-forget");
    expect(sdkCalled).toBe(true);
    expect(dto.status).toBe("pending");
  });

  // The pre-optimistic-contract version of this describe block had per-
  // errcode rejection tests (M_FORBIDDEN, M_LIMIT_EXCEEDED, M_TOO_LARGE,
  // NetworkError, ServerError fallback). Those were removed: under the
  // current contract sendMessage never rejects on SDK errors — failures
  // surface through LocalEchoUpdated → timeline.event { status: "failed" }
  // with `failure.reason` carried by eventToDto. See git history
  // (commit 8eac842) for the original shape if/when per-errcode
  // classification lands in eventToDto.
});

describe("WebDataLayer — unimplemented methods", () => {
  // Parameterized over every MatrixDataLayer method that should still throw
  // Unsupported in this first cut. When a method's real implementation lands
  // in a follow-up chunk, its entry is removed from this list and replaced
  // with a real test in that chunk's PR.
  const UNSUPPORTED_CASES: { name: string; call: (l: WebDataLayer) => Promise<unknown> }[] = [
    // loginSsoStart + loginSsoComplete are implemented now (popup SSO) — see the
    // "WebDataLayer — SSO login" block above.
    // listSpaces + getSpaceTree are implemented now — see the spaces contract
    // block and WebDataLayer's spaces adapter.
    // listMembers + getPowerLevels are implemented now — see
    // WebDataLayer.members.test.ts and the members contract block.
    // getAuditLog is implemented now (in-memory recorder) — see the audit
    // contract block and WebDataLayer.audit.test.ts.
    { name: "enablePush", call: (l) => l.enablePush() },
    { name: "disablePush", call: (l) => l.disablePush() },
  ];

  it.each(UNSUPPORTED_CASES)(
    "$name rejects with Unsupported and reports its own method name in context",
    async ({ name, call }) => {
      const { layer } = harness();
      await expect(call(layer)).rejects.toSatisfy((err) => {
        if (!DataLayerError.is(err)) return false;
        if (err.code !== "Unsupported") return false;
        return err.context?.method === name;
      });
    },
  );

  it("pushStatus returns the disabled-on-web baseline (does not throw)", async () => {
    const { layer } = harness();
    await expect(layer.pushStatus()).resolves.toEqual({ enabled: false, platform: "web" });
  });

  it("capabilities returns the baseline for the web layer", () => {
    const { layer } = harness();
    expect(layer.capabilities()).toEqual({
      tantivySearch: false,
      nativePush: false,
      backgroundSync: false,
      fileSystemStorage: false,
      typing: true,
    });
  });
});

describe("WebDataLayer — subscribe + SDK event forwarding", () => {
  it("subscribe before login returns a callable unsubscribe (pre-auth shape)", () => {
    const { layer } = harness();
    const unsub = layer.subscribe("room.updated", () => undefined);
    expect(() => {
      unsub();
    }).not.toThrow();
  });

  it("forwards ClientEvent.DeleteRoom from the SDK as a room.removed event after login", async () => {
    const { layer, authClient } = harness();
    const received: { roomId: string }[] = [];
    layer.subscribe("room.removed", (e) => {
      received.push({ roomId: e.roomId });
    });
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    authClient._emit(ClientEvent.DeleteRoom, "!gone:server");

    expect(received).toEqual([{ roomId: "!gone:server" }]);
  });

  it("forwards a Sync state transition as a session.state event after login", async () => {
    const { layer, authClient } = harness();
    const received: { state: string }[] = [];
    layer.subscribe("session.state", (e) => {
      received.push({ state: e.state });
    });
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    authClient._emit(ClientEvent.Sync, "PREPARED", null);

    expect(received).toEqual([{ state: "online" }]);
  });

  it("only fires handlers registered for the emitted event's type", async () => {
    const { layer, authClient } = harness();
    const roomHandler = vi.fn();
    const sessionHandler = vi.fn();
    layer.subscribe("room.removed", roomHandler);
    layer.subscribe("session.state", sessionHandler);
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    authClient._emit(ClientEvent.DeleteRoom, "!x:server");

    expect(roomHandler).toHaveBeenCalledTimes(1);
    expect(sessionHandler).not.toHaveBeenCalled();
  });

  it("supports multiple subscribers for the same event type", async () => {
    const { layer, authClient } = harness();
    const a = vi.fn();
    const b = vi.fn();
    layer.subscribe("room.removed", a);
    layer.subscribe("room.removed", b);
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    authClient._emit(ClientEvent.DeleteRoom, "!y:server");

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("unsubscribe stops further deliveries to that handler", async () => {
    const { layer, authClient } = harness();
    const handler = vi.fn();
    const unsub = layer.subscribe("room.removed", handler);
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");

    authClient._emit(ClientEvent.DeleteRoom, "!1:server");
    unsub();
    authClient._emit(ClientEvent.DeleteRoom, "!2:server");

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("logout detaches every SDK listener the bridge attached", async () => {
    const { layer, authClient } = harness();
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    expect(authClient._listenerCount(ClientEvent.DeleteRoom)).toBe(1);

    await layer.logout();

    expect(authClient._listenerCount(ClientEvent.DeleteRoom)).toBe(0);
    expect(authClient._listenerCount(ClientEvent.Sync)).toBe(0);
    expect(authClient._listenerCount(ClientEvent.Room)).toBe(0);
  });

  it("after logout, an emit from the (now detached) client does not reach subscribers", async () => {
    const { layer, authClient } = harness();
    const handler = vi.fn();
    layer.subscribe("room.removed", handler);
    await layer.loginPassword("https://matrix.org", "@alice:matrix.org", "secret");
    await layer.logout();

    authClient._emit(ClientEvent.DeleteRoom, "!late:server");

    expect(handler).not.toHaveBeenCalled();
  });
});
