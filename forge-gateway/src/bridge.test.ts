import { bridgeScript } from "./bridge.js";

describe("bridgeScript (child postMessage bridge)", () => {
  const js = bridgeScript("https://app.example");

  it("pins the exact configured app origin (JSON-encoded) for both checks and posts", () => {
    expect(js).toContain('var APP_ORIGIN = "https://app.example"');
  });

  it("checks exact origin AND parent source, with a strict message schema", () => {
    expect(js).toContain("e.origin !== APP_ORIGIN");
    expect(js).toContain("e.source !== window.parent");
    expect(js).toContain('d.type === "back"');
    expect(js).toContain('d.type === "theme"');
  });

  it("posts only a ready handshake to the exact origin — never a wildcard target", () => {
    expect(js).toContain('postMessage({ type: "ready" }, APP_ORIGIN)');
    expect(js).not.toContain('"*"');
    expect(js).not.toContain("'*'");
  });

  it("Back is history.back() — no URL/navigation payload is accepted", () => {
    expect(js).toContain("history.back()");
    expect(js).not.toMatch(/location\s*=/);
    expect(js).not.toContain("location.assign");
    expect(js).not.toContain(".src");
  });

  it("JSON-encodes the origin so a hostile value cannot break out of the literal", () => {
    const evil = bridgeScript('https://x"-alert(1)');
    expect(evil).toContain(JSON.stringify('https://x"-alert(1)'));
  });
});
