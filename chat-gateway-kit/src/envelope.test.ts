import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  base64url,
  createSigner,
  MIN_KEY_BYTES,
  openSealed,
  requireSigningKey,
  seal,
  SEPARATOR,
} from "./envelope.js";

class TestError extends Error {}
const err = (m: string): Error => new TestError(m);

const KEY = Buffer.alloc(32, 7);

describe("envelope golden vectors", () => {
  // A fixed key + a fixed payload must produce this exact token, forever. This is
  // the equivalence guard that was missing while three services each held their
  // own copy of the encoding: if the base64url encoding, the JSON serialisation,
  // or the HMAC ever changes, this string changes and the test fails loudly.
  const PAYLOAD = {
    iss: "kit-test",
    aud: "kit-aud",
    typ: "kit-ticket",
    u: "@alice:example.org",
    e: 4102444800000,
  };
  const EXPECTED_TOKEN =
    "eyJpc3MiOiJraXQtdGVzdCIsImF1ZCI6ImtpdC1hdWQiLCJ0eXAiOiJraXQtdGlja2V0IiwidSI6IkBhbGljZTpleGFtcGxlLm9yZyIsImUiOjQxMDI0NDQ4MDAwMDB9.AxQqcOgm2oNutF7MkE6IK5ri2jtp1_2Yp5NfBXXRcWw";

  it("seals a fixed key + fixed payload to a fixed token", () => {
    expect(seal(PAYLOAD, createSigner(KEY))).toBe(EXPECTED_TOKEN);
  });

  it("round-trips the payload through openSealed", () => {
    const token = seal(PAYLOAD, createSigner(KEY));
    expect(openSealed(token, createSigner(KEY), err)).toEqual(PAYLOAD);
  });

  it("uses base64url with no padding and a single separator", () => {
    const token = seal(PAYLOAD, createSigner(KEY));
    expect(token).toMatch(/^[A-Za-z0-9._~-]+$/);
    expect(token.split(SEPARATOR)).toHaveLength(2);
  });
});

describe("openSealed refusals", () => {
  const sign = createSigner(KEY);

  it("rejects a signature made with another key", () => {
    const token = seal({ e: 1 }, createSigner(Buffer.alloc(32, 9)));
    expect(() => openSealed(token, sign, err)).toThrow(/signature does not verify/);
  });

  it("rejects a tampered body carrying an old signature", () => {
    const token = seal({ u: "@alice:hs", e: 1 }, sign);
    const sig = token.slice(token.indexOf(SEPARATOR) + 1);
    const forgedBody = base64url(Buffer.from(JSON.stringify({ u: "@mallory:hs", e: 1 }), "utf8"));
    expect(() => openSealed(`${forgedBody}.${sig}`, sign, err)).toThrow(TestError);
  });

  it("rejects a signature of the wrong length without throwing anything else", () => {
    const token = seal({ e: 1 }, sign);
    const body = token.slice(0, token.indexOf(SEPARATOR));
    // A length mismatch must be refused as a signature failure, not surface the
    // RangeError timingSafeEqual throws on unequal lengths.
    expect(() => openSealed(`${body}.short`, sign, err)).toThrow(/signature does not verify/);
  });

  it("rejects structurally malformed tokens as TestError", () => {
    for (const bad of ["", ".", "nodot", "a.", ".b", "!!!.???"]) {
      expect(() => openSealed(bad, sign, err)).toThrow(TestError);
    }
  });

  it("rejects a correctly-signed body that is not JSON", () => {
    const body = base64url(Buffer.from("not json", "utf8"));
    const token = `${body}.${sign(body)}`;
    expect(() => openSealed(token, sign, err)).toThrow(/Malformed/);
  });
});

describe("requireSigningKey", () => {
  it(`accepts a key of exactly ${String(MIN_KEY_BYTES)} bytes`, () => {
    expect(() => requireSigningKey(Buffer.alloc(MIN_KEY_BYTES), err)).not.toThrow();
  });

  it("refuses a key below the floor, via the caller's error type", () => {
    expect(() => requireSigningKey(Buffer.alloc(MIN_KEY_BYTES - 1), err)).toThrow(TestError);
    expect(() => requireSigningKey(Buffer.alloc(8), err)).toThrow(/at least 32 bytes/);
  });
});

describe("createSigner", () => {
  it("matches a hand-rolled HMAC-SHA256 base64url digest", () => {
    const body = "some.body";
    const expected = base64url(createHmac("sha256", KEY).update(body).digest());
    expect(createSigner(KEY)(body)).toBe(expected);
  });
});
