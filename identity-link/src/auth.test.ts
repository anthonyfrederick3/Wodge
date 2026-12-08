import { describe, it, expect } from "vitest";
import { createCallerAuth } from "./auth.js";

const key = Buffer.alloc(32, 7);
const auth = createCallerAuth(key);
const valid = `Bearer ${key.toString("base64url")}`;

describe("createCallerAuth", () => {
  it("accepts the configured caller secret", () => {
    expect(auth(valid)).toBe(true);
  });
  it("rejects a missing header", () => {
    expect(auth(undefined)).toBe(false);
  });
  it("rejects an empty header", () => {
    expect(auth("")).toBe(false);
  });
  it("rejects a wrong secret of the same length", () => {
    expect(auth(`Bearer ${Buffer.alloc(32, 8).toString("base64url")}`)).toBe(false);
  });
  it("rejects a non-Bearer scheme", () => {
    expect(auth(key.toString("base64url"))).toBe(false);
  });
  it("rejects a secret of the wrong length without throwing", () => {
    expect(auth("Bearer c2hvcnQ")).toBe(false);
  });
  it("rejects Bearer with no value", () => {
    expect(auth("Bearer ")).toBe(false);
  });
});
