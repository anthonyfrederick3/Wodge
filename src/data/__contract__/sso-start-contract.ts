import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/**
 * Reusable `loginSsoStart` contract: both layers must hand back a CSRF `state`
 * plus a well-formed `authorizeUrl`, and an `idpId` (a per-provider button) must
 * TARGET that identity provider — the URL differs from the pickerless start and
 * carries the (encoded) idp id. The transport specifics (the exact Matrix
 * `/login/sso/redirect/{idpId}` path on Web/native) are covered per-layer; this
 * pins the behavior the auth UI relies on.
 */
export function describeSsoStartContract(name: string, makeLayer: () => MatrixDataLayer) {
  describe(`${name} loginSsoStart contract`, () => {
    it("returns a state nonce and a valid authorize URL", async () => {
      const flow = await makeLayer().loginSsoStart("https://hs.example");
      expect(flow.state.length).toBeGreaterThan(0);
      expect(() => new URL(flow.authorizeUrl)).not.toThrow();
    });

    it("targets the given identity provider (per-IdP button)", async () => {
      const layer = makeLayer();
      const generic = await layer.loginSsoStart("https://hs.example");
      const targeted = await layer.loginSsoStart("https://hs.example", "oidc-keycloak");
      expect(targeted.authorizeUrl).toContain("oidc-keycloak");
      expect(targeted.authorizeUrl).not.toBe(generic.authorizeUrl);
      // The idp id is a PATH SEGMENT — characters that would break out of it must be encoded.
      const hostile = await layer.loginSsoStart("https://hs.example", "a/b?c");
      expect(hostile.authorizeUrl).not.toContain("a/b?c");
      expect(hostile.authorizeUrl).toContain("a%2Fb%3Fc");
    });
  });
}
