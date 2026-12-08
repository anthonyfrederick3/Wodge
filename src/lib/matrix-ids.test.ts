import { describe, it, expect } from "vitest";
import {
  domainOf,
  qualifyUserId,
  qualifyRoomQuery,
  roomAliasLocalpartFromName,
} from "./matrix-ids";

describe("domainOf", () => {
  it("returns the part after the first colon", () => {
    expect(domainOf("@alice:agency.gov")).toBe("agency.gov");
    expect(domainOf("@a:localhost:8448")).toBe("localhost:8448");
    expect(domainOf("nope")).toBe("");
  });
});

describe("qualifyUserId", () => {
  it("leaves an already-qualified id alone", () => {
    expect(qualifyUserId("@bob:other.gov", "agency.gov")).toBe("@bob:other.gov");
  });
  it("qualifies a bare localpart with the home domain", () => {
    expect(qualifyUserId("bob", "agency.gov")).toBe("@bob:agency.gov");
  });
  it("adds only the sigil when a domain is already present", () => {
    expect(qualifyUserId("bob:other.gov", "agency.gov")).toBe("@bob:other.gov");
  });
  it("trims surrounding whitespace", () => {
    expect(qualifyUserId("  bob  ", "agency.gov")).toBe("@bob:agency.gov");
  });
});

describe("qualifyRoomQuery", () => {
  it("leaves a room id or alias alone", () => {
    expect(qualifyRoomQuery("!abc:agency.gov", "agency.gov")).toBe("!abc:agency.gov");
    expect(qualifyRoomQuery("#general:other.gov", "agency.gov")).toBe("#general:other.gov");
  });
  it("qualifies a bare name into an alias with the home domain", () => {
    expect(qualifyRoomQuery("general", "agency.gov")).toBe("#general:agency.gov");
  });
  it("adds only the sigil when a domain is already present", () => {
    expect(qualifyRoomQuery("general:other.gov", "agency.gov")).toBe("#general:other.gov");
  });
});

describe("roomAliasLocalpartFromName", () => {
  it("keeps the room name as the alias prefix and adds a unique suffix", () => {
    expect(roomAliasLocalpartFromName("PublicNew")).toMatch(/^PublicNew-[a-z0-9]{14}$/);
  });

  it("normalizes whitespace and strips unsafe characters", () => {
    expect(roomAliasLocalpartFromName(" Project X! ")).toMatch(/^Project-X-[a-z0-9]{14}$/);
  });

  it("returns undefined when no safe alias characters remain", () => {
    expect(roomAliasLocalpartFromName("!!!")).toBeUndefined();
  });
});
