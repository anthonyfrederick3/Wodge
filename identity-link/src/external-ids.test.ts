import { describe, it, expect } from "vitest";
import { createLookup } from "./external-ids.js";

const deps = (fetchImpl: typeof fetch) => ({
  homeserver: "http://hs.test",
  adminToken: "admin-token",
  authProvider: "oidc-keycloak",
  issuer: "http://idp.test/realms/chat-dev",
  fetchImpl,
});

const ok = (body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
const status = (code: number) =>
  (async () => new Response("", { status: code })) as unknown as typeof fetch;

describe("createLookup", () => {
  it("returns the subject for the configured auth provider", async () => {
    const lookup = createLookup(
      deps(ok({ external_ids: [{ auth_provider: "oidc-keycloak", external_id: "uuid-1" }] })),
    );
    expect(await lookup("@alice:hs.test")).toEqual({
      issuer: "http://idp.test/realms/chat-dev",
      subject: "uuid-1",
    });
  });

  it("picks the configured provider when several are bound", async () => {
    const lookup = createLookup(
      deps(
        ok({
          external_ids: [
            { auth_provider: "oidc-other", external_id: "wrong" },
            { auth_provider: "oidc-keycloak", external_id: "right" },
          ],
        }),
      ),
    );
    expect((await lookup("@alice:hs.test"))?.subject).toBe("right");
  });

  it("returns null when the account has no binding for this provider", async () => {
    const lookup = createLookup(
      deps(ok({ external_ids: [{ auth_provider: "oidc-other", external_id: "uuid-2" }] })),
    );
    expect(await lookup("@bob:hs.test")).toBeNull();
  });

  it("returns null for an account with no external ids at all", async () => {
    const lookup = createLookup(deps(ok({ external_ids: [] })));
    expect(await lookup("@local:hs.test")).toBeNull();
  });

  it("returns null when external_ids is absent entirely", async () => {
    const lookup = createLookup(deps(ok({})));
    expect(await lookup("@local:hs.test")).toBeNull();
  });

  it("returns null for an unknown user (404) — a real 'no binding' answer", async () => {
    const lookup = createLookup(deps(status(404)));
    expect(await lookup("@ghost:hs.test")).toBeNull();
  });

  // The doctrine: a failure is not a denial. Returning null from any of these
  // would silently strip every group grant the moment the token expired.
  it("THROWS on 401 — a rejected admin token is not an answer", async () => {
    const lookup = createLookup(deps(status(401)));
    await expect(lookup("@alice:hs.test")).rejects.toThrow(/could not be asked/i);
  });

  it("THROWS on 403", async () => {
    const lookup = createLookup(deps(status(403)));
    await expect(lookup("@alice:hs.test")).rejects.toThrow(/could not be asked/i);
  });

  it("THROWS on 500", async () => {
    const lookup = createLookup(deps(status(500)));
    await expect(lookup("@alice:hs.test")).rejects.toThrow(/could not be asked/i);
  });

  it("THROWS on 429 — rate limited is not 'no binding'", async () => {
    const lookup = createLookup(deps(status(429)));
    await expect(lookup("@alice:hs.test")).rejects.toThrow(/could not be asked/i);
  });

  it("THROWS when the network fails", async () => {
    const boom = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const lookup = createLookup(deps(boom));
    await expect(lookup("@alice:hs.test")).rejects.toThrow(/could not be asked/i);
  });

  it("THROWS on an unparseable body", async () => {
    const bad = (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch;
    const lookup = createLookup(deps(bad));
    await expect(lookup("@alice:hs.test")).rejects.toThrow(/could not be asked/i);
  });

  it("never derives a subject from the localpart", async () => {
    const lookup = createLookup(deps(ok({ external_ids: [] })));
    expect(await lookup("@alice:hs.test")).toBeNull();
  });

  it("url-encodes the mxid so the sigil and colon cannot split the path", async () => {
    let seen = "";
    const spy = (async (u: string) => {
      seen = u;
      return new Response(JSON.stringify({ external_ids: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await createLookup(deps(spy))("@alice:hs.test");
    expect(seen).toBe("http://hs.test/_synapse/admin/v2/users/%40alice%3Ahs.test");
  });
});
