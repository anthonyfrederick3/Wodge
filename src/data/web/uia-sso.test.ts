import { describe, it, expect } from "vitest";
import { uiaOffersPassword, uiaOffersSso, uiaSsoFallbackUrl } from "./uia-sso";

/** A 401 UIA error shaped like matrix-js-sdk's MatrixError (challenge on .data). */
function uia(flows: string[][], session = "uia-123") {
  return { httpStatus: 401, data: { session, flows: flows.map((stages) => ({ stages })) } };
}

describe("uia-sso helpers", () => {
  it("detects an SSO stage in the challenge flows", () => {
    expect(uiaOffersSso(uia([["m.login.sso"]]))).toBe(true);
    expect(uiaOffersSso(uia([["m.login.password"]]))).toBe(false);
    // Multiple flows, one of which is SSO.
    expect(uiaOffersSso(uia([["m.login.password"], ["m.login.sso"]]))).toBe(true);
  });

  it("detects a password stage", () => {
    expect(uiaOffersPassword(uia([["m.login.password"]]))).toBe(true);
    expect(uiaOffersPassword(uia([["m.login.sso"]]))).toBe(false);
  });

  it("returns false for non-UIA / malformed errors (never throws)", () => {
    expect(uiaOffersSso(new Error("boom"))).toBe(false);
    expect(uiaOffersSso(null)).toBe(false);
    expect(uiaOffersSso({ data: { flows: "nonsense" } })).toBe(false);
    expect(uiaOffersPassword(undefined)).toBe(false);
  });

  it("builds the UIA-SSO fallback URL, trimming a trailing slash + encoding the session", () => {
    expect(uiaSsoFallbackUrl("https://hs.example", "s1")).toBe(
      "https://hs.example/_matrix/client/v3/auth/m.login.sso/fallback/web?session=s1",
    );
    // Trailing slash on baseUrl is normalized; the session is URL-encoded.
    expect(uiaSsoFallbackUrl("https://hs.example/", "a b/c")).toBe(
      "https://hs.example/_matrix/client/v3/auth/m.login.sso/fallback/web?session=a%20b%2Fc",
    );
  });
});
