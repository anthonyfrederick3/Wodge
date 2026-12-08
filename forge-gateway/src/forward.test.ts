import { forward } from "./forward.js";

describe("forward", () => {
  it("forwards method, path and headers to the upstream and returns the response", async () => {
    let seen: { url: string; method: string | undefined } | undefined;
    const fake: typeof fetch = async (url, init) => {
      seen = { url: String(url), method: (init ?? {}).method };
      return new Response("hello", { status: 200, headers: { "content-type": "text/plain" } });
    };
    const res = await forward(
      "http://forgejo:3000",
      { method: "GET", path: "/api/v1/version", headers: { accept: "application/json" } },
      fake,
    );
    expect(seen?.url).toBe("http://forgejo:3000/api/v1/version");
    expect(seen?.method).toBe("GET");
    expect(res.status).toBe(200);
    expect(res.body.toString("utf8")).toBe("hello");
    expect(res.headers["content-type"]).toBe("text/plain");
  });

  it("omits the body for a GET request", async () => {
    let hadBody = true;
    const fake: typeof fetch = async (_url, init) => {
      hadBody = (init ?? {}).body !== undefined && (init ?? {}).body !== null;
      return new Response(null, { status: 204 });
    };
    await forward(
      "http://x",
      { method: "GET", path: "/", headers: {}, body: Buffer.from("ignored") },
      fake,
    );
    expect(hadBody).toBe(false);
  });

  it("preserves binary bodies and multiple set-cookie headers", async () => {
    const bytes = Buffer.from([0x00, 0xff, 0x10, 0x80]);
    const fake: typeof fetch = async () =>
      new Response(bytes, {
        status: 200,
        headers: [
          ["set-cookie", "a=1"],
          ["set-cookie", "b=2"],
          ["content-type", "application/octet-stream"],
        ],
      });
    const res = await forward("http://x", { method: "GET", path: "/git/pack", headers: {} }, fake);
    expect(res.body.equals(bytes)).toBe(true);
    expect(res.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
  });
});
