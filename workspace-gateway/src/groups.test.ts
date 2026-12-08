import { describe, it, expect } from "vitest";
import { createGroupResolver, GroupsUnavailable } from "./groups.js";

const subject = { issuer: "http://idp", subject: "sub-uuid" };

const router = (routes: Record<string, { status?: number; body?: unknown }>) =>
  (async (url: string) => {
    // Longest fragment first: `/users/<id>/groups` contains `/users/<id>`, and
    // insertion-order matching would answer the group call with the profile.
    const ordered = Object.entries(routes).sort((a, b) => b[0].length - a[0].length);
    for (const [frag, r] of ordered) {
      if (url.includes(frag)) {
        return new Response(JSON.stringify(r.body ?? null), { status: r.status ?? 200 });
      }
    }
    return new Response("null", { status: 404 });
  }) as unknown as typeof fetch;

const deps = (fetchImpl: typeof fetch) => ({
  keycloakUrl: "http://kc",
  realm: "chat-dev",
  clientId: "workspace-gateway",
  clientSecret: "secret",
  fetchImpl,
});

const TOKEN = { "protocol/openid-connect/token": { body: { access_token: "t", expires_in: 60 } } };

describe("createGroupResolver", () => {
  it("returns stable group IDs, never names or paths", async () => {
    const resolve = createGroupResolver(
      deps(
        router({
          ...TOKEN,
          "/users/sub-uuid/groups": {
            body: [{ id: "g-uuid-1", name: "engineering", path: "/engineering" }],
          },
          "/users/sub-uuid": { body: { enabled: true } },
        }),
      ),
    );
    const groups = await resolve(subject);
    expect(groups).toEqual(["g-uuid-1"]);
    expect(JSON.stringify(groups)).not.toContain("engineering");
  });

  // Offboarding at the IdP must revoke immediately (Codex round 3).
  it("returns null for a DISABLED subject even though the token is still valid", async () => {
    const resolve = createGroupResolver(
      deps(
        router({
          ...TOKEN,
          "/users/sub-uuid": { body: { enabled: false } },
          "/users/sub-uuid/groups": { body: [{ id: "g-uuid-1" }] },
        }),
      ),
    );
    expect(await resolve(subject)).toBeNull();
  });

  it("returns null for a subject Keycloak does not know", async () => {
    const resolve = createGroupResolver(
      deps(router({ ...TOKEN, "/users/sub-uuid": { status: 404 } })),
    );
    expect(await resolve(subject)).toBeNull();
  });

  it("THROWS when the token endpoint fails", async () => {
    const resolve = createGroupResolver(
      deps(router({ "protocol/openid-connect/token": { status: 500 } })),
    );
    await expect(resolve(subject)).rejects.toBeInstanceOf(GroupsUnavailable);
  });

  it("THROWS when a 200 group response is not an array", async () => {
    const resolve = createGroupResolver(
      deps(
        router({
          ...TOKEN,
          "/users/sub-uuid/groups": { body: { not: "an array" } },
          "/users/sub-uuid": { body: { enabled: true } },
        }),
      ),
    );
    await expect(resolve(subject)).rejects.toBeInstanceOf(GroupsUnavailable);
  });

  it("THROWS when the group lookup fails — not a denial", async () => {
    const resolve = createGroupResolver(
      deps(
        router({
          ...TOKEN,
          "/users/sub-uuid": { body: { enabled: true } },
          "/users/sub-uuid/groups": { status: 500 },
        }),
      ),
    );
    await expect(resolve(subject)).rejects.toBeInstanceOf(GroupsUnavailable);
  });

  it("caches the admin token across calls", async () => {
    let tokenCalls = 0;
    const spy = (async (url: string) => {
      if (url.includes("openid-connect/token")) {
        tokenCalls += 1;
        return new Response(JSON.stringify({ access_token: "t", expires_in: 60 }), { status: 200 });
      }
      if (url.endsWith("/groups")) return new Response("[]", { status: 200 });
      return new Response(JSON.stringify({ enabled: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const resolve = createGroupResolver(deps(spy));
    await resolve(subject);
    await resolve(subject);
    expect(tokenCalls).toBe(1);
  });

  it("re-mints the admin token once it expires", async () => {
    let tokenCalls = 0;
    let clock = 1_000_000;
    const spy = (async (url: string) => {
      if (url.includes("openid-connect/token")) {
        tokenCalls += 1;
        return new Response(JSON.stringify({ access_token: "t", expires_in: 60 }), { status: 200 });
      }
      if (url.endsWith("/groups")) return new Response("[]", { status: 200 });
      return new Response(JSON.stringify({ enabled: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const resolve = createGroupResolver({ ...deps(spy), now: () => clock });
    await resolve(subject);
    clock += 120_000;
    await resolve(subject);
    expect(tokenCalls).toBe(2);
  });
});

describe("active-subject confirmation", () => {
  const TOKEN2 = {
    "protocol/openid-connect/token": { body: { access_token: "t", expires_in: 60 } },
  };

  // "We could not confirm this account is active" must not read as "it is active".
  it("THROWS when the user response omits `enabled`", async () => {
    const resolve = createGroupResolver(
      deps(router({ ...TOKEN2, "/users/sub-uuid": { body: { username: "alice" } } })),
    );
    await expect(resolve(subject)).rejects.toBeInstanceOf(GroupsUnavailable);
  });

  it("THROWS when `enabled` is not a boolean", async () => {
    const resolve = createGroupResolver(
      deps(router({ ...TOKEN2, "/users/sub-uuid": { body: { enabled: "yes" } } })),
    );
    await expect(resolve(subject)).rejects.toBeInstanceOf(GroupsUnavailable);
  });
});
