import { createForgejoAdmin, deriveDisplayName, deriveUsername } from "./forgejo-admin.js";

describe("deriveDisplayName", () => {
  it("is the Matrix localpart (Forgejo shows it instead of the username handle)", () => {
    expect(deriveDisplayName("@admin:localhost")).toBe("admin");
    expect(deriveDisplayName("@Alice.Smith:example.org")).toBe("Alice.Smith");
  });

  it("falls back to 'user' for a malformed id", () => {
    expect(deriveDisplayName("")).toBe("user");
  });

  it("strips header-unsafe bytes so a weird localpart can't 500 every request", () => {
    // Control chars / CR-LF removed, not passed through to the header.
    expect(deriveDisplayName("@ab\r\ncd:hs")).toBe("abcd");
    // Non-Latin1 removed; if nothing usable remains, the neutral fallback.
    expect(deriveDisplayName("@\u{1f600}:hs")).toBe("user");
  });
});

describe("deriveUsername", () => {
  it("is deterministic, prefixed, sanitised and within Forgejo's limits", () => {
    const u = deriveUsername("@Alice.Smith:example.org");
    expect(u).toBe(deriveUsername("@Alice.Smith:example.org"));
    expect(u.startsWith("mx-")).toBe(true);
    expect(u.length).toBeLessThanOrEqual(40);
    expect(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(u)).toBe(true);
  });

  it("distinguishes users whose localparts sanitise to the same string", () => {
    expect(deriveUsername("@a.b:hs")).not.toBe(deriveUsername("@a-b:hs"));
  });
});

describe("createForgejoAdmin.provision", () => {
  it("derives only when no admin token is set (auto-registration)", async () => {
    let called = false;
    const admin = createForgejoAdmin({
      origin: "http://f",
      fetchImpl: (async () => {
        called = true;
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    const id = await admin.provision("@alice:hs");
    expect(id.username.startsWith("mx-alice")).toBe(true);
    expect(called).toBe(false);
  });

  it("creates the user when missing (404 → POST admin/users) with the localpart as full name", async () => {
    const seen: string[] = [];
    let createdFullName: unknown;
    const fetchImpl: typeof fetch = async (url, init) => {
      const method = (init ?? {}).method ?? "GET";
      seen.push(`${method} ${String(url)}`);
      if (method === "GET") return new Response(null, { status: 404 });
      createdFullName = JSON.parse(String((init ?? {}).body)).full_name;
      return new Response("{}", { status: 201 });
    };
    const admin = createForgejoAdmin({ origin: "http://f", adminToken: "tok", fetchImpl });
    await admin.provision("@bob:hs");
    expect(seen.some((s) => s.startsWith("GET") && s.includes("/api/v1/users/"))).toBe(true);
    expect(seen.some((s) => s.startsWith("POST") && s.includes("/api/v1/admin/users"))).toBe(true);
    // The display name, not the raw "@bob:hs" user id.
    expect(createdFullName).toBe("bob");
  });

  it("tolerates an already-existing user (200 → no create POST)", async () => {
    let posts = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      if ((init ?? {}).method === "POST") posts++;
      return new Response("{}", { status: 200 });
    };
    const admin = createForgejoAdmin({ origin: "http://f", adminToken: "tok", fetchImpl });
    await admin.provision("@carol:hs");
    expect(posts).toBe(0);
  });
});
