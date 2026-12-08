import { describe, it, expect } from "vitest";
import { isWorkspaceCapability, isWorkspaceDocKind, parseWorkspacePrincipal } from "./parse";

describe("isWorkspaceDocKind", () => {
  it("accepts the four CryptPad applications", () => {
    for (const k of ["doc", "sheet", "slide", "form"]) expect(isWorkspaceDocKind(k)).toBe(true);
  });
  it("rejects anything else", () => {
    expect(isWorkspaceDocKind("whiteboard")).toBe(false);
    expect(isWorkspaceDocKind(undefined)).toBe(false);
  });
});

describe("isWorkspaceCapability", () => {
  it("accepts view and edit only", () => {
    expect(isWorkspaceCapability("view")).toBe(true);
    expect(isWorkspaceCapability("edit")).toBe(true);
    expect(isWorkspaceCapability("own")).toBe(false);
  });
});

describe("parseWorkspacePrincipal", () => {
  it("accepts a well-formed principal of each kind", () => {
    expect(parseWorkspacePrincipal({ kind: "user", value: "@a:hs.gov" })).toEqual({
      kind: "user",
      value: "@a:hs.gov",
    });
    expect(parseWorkspacePrincipal({ kind: "room", value: "!r:hs.gov" })?.kind).toBe("room");
    expect(parseWorkspacePrincipal({ kind: "domain", value: "hs.gov" })?.kind).toBe("domain");
    expect(
      parseWorkspacePrincipal({ kind: "idp-group", value: "7ec7ea8d-2a81-496a-b551-01f6365057d6" })
        ?.kind,
    ).toBe("idp-group");
    expect(parseWorkspacePrincipal({ kind: "link", value: "tok" })?.kind).toBe("link");
  });

  // The rule that matters: a group must be identified, not named.
  it("rejects an idp-group given a NAME or a PATH", () => {
    expect(parseWorkspacePrincipal({ kind: "idp-group", value: "engineering" })).toBeNull();
    expect(parseWorkspacePrincipal({ kind: "idp-group", value: "/engineering" })).toBeNull();
  });

  it("rejects malformed values", () => {
    expect(parseWorkspacePrincipal({ kind: "user", value: "alice" })).toBeNull();
    expect(parseWorkspacePrincipal({ kind: "room", value: "r" })).toBeNull();
    expect(parseWorkspacePrincipal({ kind: "domain", value: "not a domain" })).toBeNull();
    expect(parseWorkspacePrincipal({ kind: "link", value: "" })).toBeNull();
  });

  it("rejects an unknown kind and non-objects", () => {
    expect(parseWorkspacePrincipal({ kind: "everyone", value: "*" })).toBeNull();
    expect(parseWorkspacePrincipal(null)).toBeNull();
    expect(parseWorkspacePrincipal("user")).toBeNull();
  });

  it("carries a link row's own domain restriction", () => {
    expect(parseWorkspacePrincipal({ kind: "link", value: "t", domain: "hs.gov" })).toEqual({
      kind: "link",
      value: "t",
      domain: "hs.gov",
    });
  });
});
