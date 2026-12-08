import { createHash } from "node:crypto";
import { sha256Hex } from "./sha256";

/**
 * Pinned against FIPS 180-4's own vectors first — the implementation must
 * match the SPECIFICATION, not merely itself — then against node's OpenSSL
 * across shapes chosen to cross every padding boundary.
 */

describe("sha256Hex", () => {
  it("matches the FIPS 180-4 test vectors", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  it("agrees with OpenSSL across padding boundaries and multibyte input", () => {
    const cases = [
      "a",
      // 55 bytes: the largest message fitting one block with its padding.
      "x".repeat(55),
      // 56 bytes: the smallest forcing a second, padding-only block.
      "x".repeat(56),
      "x".repeat(64),
      "x".repeat(1000),
      // Multibyte UTF-8: hashing is over the ENCODED bytes.
      "board \u{1F4CB} ceremony — ретро",
      JSON.stringify({ kind: "ceremony-reveal", draftIds: ["a", "b"] }),
    ];
    for (const input of cases) {
      expect(sha256Hex(input)).toBe(createHash("sha256").update(input, "utf8").digest("hex"));
    }
  });
});
