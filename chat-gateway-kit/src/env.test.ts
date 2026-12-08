import { describe, expect, it } from "vitest";
import {
  optional,
  optionalBool,
  optionalInt,
  required,
  requiredKey,
  requiredOrigin,
} from "./env.js";

describe("required / optional", () => {
  it("returns a set value and throws on a missing or empty one", () => {
    expect(required({ A: "x" }, "A")).toBe("x");
    expect(() => required({}, "A")).toThrow(/missing required environment variable A/);
    expect(() => required({ A: "" }, "A")).toThrow(/A/);
  });

  it("falls back only when unset or empty", () => {
    expect(optional({ A: "x" }, "A", "d")).toBe("x");
    expect(optional({ A: "" }, "A", "d")).toBe("d");
    expect(optional({}, "A", "d")).toBe("d");
  });
});

describe("optionalInt", () => {
  it("parses a non-negative integer and applies the fallback", () => {
    expect(optionalInt({ N: "42" }, "N", 7)).toBe(42);
    expect(optionalInt({}, "N", 7)).toBe(7);
    expect(optionalInt({ N: "" }, "N", 7)).toBe(7);
  });

  it("rejects anything that is not a bare non-negative integer", () => {
    expect(() => optionalInt({ N: "9001abc" }, "N", 0)).toThrow(/non-negative integer/);
    expect(() => optionalInt({ N: "-5" }, "N", 0)).toThrow(/non-negative integer/);
    expect(() => optionalInt({ N: "1.5" }, "N", 0)).toThrow(/non-negative integer/);
  });
});

describe("optionalBool", () => {
  it("reads true/1 as true and everything else as false, with a fallback", () => {
    expect(optionalBool({ B: "true" }, "B", false)).toBe(true);
    expect(optionalBool({ B: "1" }, "B", false)).toBe(true);
    expect(optionalBool({ B: "no" }, "B", true)).toBe(false);
    expect(optionalBool({}, "B", true)).toBe(true);
  });
});

describe("requiredKey", () => {
  it("decodes base64 to a Buffer at or above the 32-byte floor", () => {
    const key = requiredKey({ K: Buffer.alloc(32, 3).toString("base64") }, "K");
    expect(key.length).toBe(32);
  });

  it("refuses a key that decodes below 32 bytes", () => {
    expect(() => requiredKey({ K: Buffer.alloc(16).toString("base64") }, "K")).toThrow(
      /at least 32 bytes/,
    );
  });

  it("refuses a missing key", () => {
    expect(() => requiredKey({}, "K")).toThrow(/missing required environment variable K/);
  });
});

describe("requiredOrigin", () => {
  it("returns the canonical origin for a bare http(s) origin", () => {
    expect(requiredOrigin({ O: "http://app.localhost:5173" }, "O", false)).toBe(
      "http://app.localhost:5173",
    );
  });

  it("rejects non-http protocols", () => {
    expect(() => requiredOrigin({ O: "ftp://x" }, "O", false)).toThrow(/http/);
  });

  it("rejects a non-bare origin even where URL parsing would normalise it", () => {
    expect(() => requiredOrigin({ O: "http://x.test/path" }, "O", false)).toThrow(/bare origin/);
    expect(() => requiredOrigin({ O: "http://x.test/%2e" }, "O", false)).toThrow(/bare origin/);
    expect(() => requiredOrigin({ O: "http://x.test?" }, "O", false)).toThrow(/bare origin/);
  });

  it("rejects embedded credentials", () => {
    expect(() => requiredOrigin({ O: "http://u:p@x.test" }, "O", false)).toThrow(
      /must not contain credentials/,
    );
  });

  it("requires https when asked", () => {
    expect(() => requiredOrigin({ O: "http://x.test" }, "O", true)).toThrow(/https in production/);
    expect(requiredOrigin({ O: "https://x.test" }, "O", true)).toBe("https://x.test");
  });
});
