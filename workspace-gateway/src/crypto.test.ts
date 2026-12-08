import { describe, it, expect } from "vitest";
import { seal, open, mintShareToken, hashShareToken, shareTokenMatches } from "./crypto.js";

const key = Buffer.alloc(32, 9);

describe("seal / open", () => {
  it("round-trips a document", () => {
    const doc = Buffer.from("a workspace document with CUI in it");
    expect(open(key, seal(key, doc)).toString()).toBe(doc.toString());
  });

  it("round-trips empty content", () => {
    expect(open(key, seal(key, Buffer.alloc(0))).length).toBe(0);
  });

  it("uses a fresh IV per seal, so identical plaintexts differ at rest", () => {
    const a = seal(key, Buffer.from("same"));
    const b = seal(key, Buffer.from("same"));
    expect(a.iv.equals(b.iv)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
  });

  it("refuses a tampered ciphertext rather than returning wrong plaintext", () => {
    const sealed = seal(key, Buffer.from("original"));
    const tampered = Buffer.from(sealed.ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    expect(() => open(key, { iv: sealed.iv, ciphertext: tampered })).toThrow();
  });

  it("refuses a tampered IV", () => {
    const sealed = seal(key, Buffer.from("original"));
    const iv = Buffer.from(sealed.iv);
    iv[0] = (iv[0] ?? 0) ^ 0xff;
    expect(() => open(key, { iv, ciphertext: sealed.ciphertext })).toThrow();
  });

  it("refuses the wrong key", () => {
    const sealed = seal(key, Buffer.from("original"));
    expect(() => open(Buffer.alloc(32, 1), sealed)).toThrow();
  });

  it("refuses a truncated ciphertext instead of reading past the tag", () => {
    expect(() => open(key, { iv: Buffer.alloc(12), ciphertext: Buffer.alloc(4) })).toThrow(
      /too short/,
    );
  });
});

describe("share tokens", () => {
  it("mints high-entropy, distinct tokens", () => {
    const a = mintShareToken();
    const b = mintShareToken();
    expect(a).not.toBe(b);
    // 32 random bytes in base64url.
    expect(a.length).toBeGreaterThanOrEqual(42);
  });

  it("stores only a hash — the stored value is not a working link", () => {
    const token = mintShareToken();
    expect(hashShareToken(token)).not.toBe(token);
  });

  it("matches a correct token and rejects a wrong one", () => {
    const token = mintShareToken();
    const stored = hashShareToken(token);
    expect(shareTokenMatches(token, stored)).toBe(true);
    expect(shareTokenMatches(mintShareToken(), stored)).toBe(false);
  });

  it("rejects a malformed presented token without throwing", () => {
    expect(shareTokenMatches("", hashShareToken("x"))).toBe(false);
  });
});
