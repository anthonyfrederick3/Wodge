import { verifyToken } from "./verify-token.js";

const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });

describe("verifyToken", () => {
  it("returns the user id for a valid token", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok({ user_id: "@alice:example.org" }));
    expect(await verifyToken("https://hs.example.org", "tok", fetchImpl)).toBe(
      "@alice:example.org",
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://hs.example.org/_matrix/client/v3/account/whoami",
      { headers: { Authorization: "Bearer tok" } },
    );
  });

  it("rejects an invalid token", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    await expect(verifyToken("https://hs.example.org", "bad", fetchImpl)).rejects.toThrow(
      /invalid token/i,
    );
  });

  it.each([500, 502, 429])("distinguishes a %i from an invalid token", async (status) => {
    // A caller that treats every failure as "invalid token" signs the user
    // out because the homeserver restarted.
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status });
    await expect(verifyToken("https://hs.example.org", "tok", fetchImpl)).rejects.toThrow(
      /cannot verify token/i,
    );
  });

  it("rejects a malformed whoami response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok({}));
    await expect(verifyToken("https://hs.example.org", "tok", fetchImpl)).rejects.toThrow(
      /user_id/i,
    );
  });

  it("rejects a whoami response whose user_id is not a string", async () => {
    // The response is untrusted input like any other network payload. A cast
    // alone would let `user_id: 42` become an identity downstream.
    const fetchImpl = vi.fn().mockResolvedValue(ok({ user_id: 42 }));
    await expect(verifyToken("https://hs.example.org", "tok", fetchImpl)).rejects.toThrow(
      /user_id/i,
    );
  });

  it("never puts the token in the URL", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok({ user_id: "@alice:example.org" }));
    await verifyToken("https://hs.example.org", "s3cret", fetchImpl);
    const [url] = fetchImpl.mock.calls[0] as [string];
    // Query strings land in access logs and proxy caches; the header does not.
    expect(url).not.toContain("s3cret");
  });
});
