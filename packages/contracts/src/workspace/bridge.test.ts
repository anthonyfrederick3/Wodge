import { describe, it, expect } from "vitest";
import { WORKSPACE_BRIDGE_VERSION, parseHostMessage, parseAppMessage } from "./bridge";

const V = WORKSPACE_BRIDGE_VERSION;

describe("parseHostMessage (host → app, untrusted inbound)", () => {
  it("accepts the ready handshake", () => {
    expect(parseHostMessage({ type: "workspace.ready", version: V })).toEqual({
      type: "workspace.ready",
      version: V,
    });
  });

  it("accepts a generated session key, carrying the CAS fingerprints", () => {
    const msg = {
      type: "workspace.newKey",
      version: V,
      padId: "p1",
      key: "sess-abc",
      old: null,
      new: "fp-2",
    };
    expect(parseHostMessage(msg)).toEqual(msg);
  });

  it("accepts a save carrying the edited bytes", () => {
    const content = new Uint8Array([1, 2, 3]);
    const parsed = parseHostMessage({ type: "workspace.save", version: V, padId: "p1", content });
    expect(parsed).toEqual({ type: "workspace.save", version: V, padId: "p1", content });
    // The SAME buffer passes through — no copy, so a large doc isn't cloned twice.
    if (parsed?.type === "workspace.save") expect(parsed.content).toBe(content);
  });

  it("accepts an error with a null padId (nothing open yet)", () => {
    expect(
      parseHostMessage({ type: "workspace.error", version: V, padId: null, message: "boom" }),
    ).toEqual({ type: "workspace.error", version: V, padId: null, message: "boom" });
  });

  it("FAILS CLOSED on a version it does not understand", () => {
    // A newer host must be dropped, not half-interpreted under this app's rules.
    expect(parseHostMessage({ type: "workspace.ready", version: V + 1 })).toBeNull();
    expect(
      parseHostMessage({
        type: "workspace.newKey",
        version: 999,
        padId: "p",
        key: "k",
        old: null,
        new: null,
      }),
    ).toBeNull();
  });

  it("drops malformed messages rather than trusting them", () => {
    // The channel is cross-origin; a compromised host could send any of these.
    expect(
      parseHostMessage({
        type: "workspace.newKey",
        version: V,
        padId: "",
        key: "k",
        old: null,
        new: null,
      }),
    ).toBeNull();
    expect(
      parseHostMessage({
        type: "workspace.newKey",
        version: V,
        padId: "p",
        key: "",
        old: null,
        new: null,
      }),
    ).toBeNull();
    expect(
      parseHostMessage({
        type: "workspace.newKey",
        version: V,
        padId: "p",
        key: "k",
        old: 5,
        new: null,
      }),
    ).toBeNull();
    // Save content MUST be bytes — a string (or a plain array) is refused, so the
    // storage layer never encrypts something that isn't the document.
    expect(
      parseHostMessage({ type: "workspace.save", version: V, padId: "p", content: "not-bytes" }),
    ).toBeNull();
    expect(
      parseHostMessage({ type: "workspace.save", version: V, padId: "p", content: [1, 2, 3] }),
    ).toBeNull();
    expect(
      parseHostMessage({ type: "workspace.error", version: V, padId: 5, message: "x" }),
    ).toBeNull();
    expect(
      parseHostMessage({ type: "workspace.error", version: V, padId: null, message: 5 }),
    ).toBeNull();
    expect(parseHostMessage({ type: "workspace.unknown", version: V })).toBeNull();
    expect(parseHostMessage(null)).toBeNull();
    expect(parseHostMessage("nope")).toBeNull();
    expect(parseHostMessage({ type: "workspace.ready" })).toBeNull();
  });
});

describe("parseAppMessage (app → host, untrusted inbound)", () => {
  it("accepts an open for an existing pad (bytes + key)", () => {
    const content = new Uint8Array([9, 9]);
    const msg = {
      type: "workspace.open",
      version: V,
      padId: "p1",
      kind: "doc",
      title: "Notes",
      content,
      key: "sess-k",
    };
    expect(parseAppMessage(msg)).toEqual(msg);
  });

  it("accepts an open for a NEW pad (null content + null key)", () => {
    // CryptPad will generate both, handed back via workspace.newKey.
    const msg = {
      type: "workspace.open",
      version: V,
      padId: "p1",
      kind: "sheet",
      title: "",
      content: null,
      key: null,
    };
    expect(parseAppMessage(msg)).toEqual(msg);
  });

  it("accepts every pad kind and a theme sync", () => {
    for (const kind of ["doc", "sheet", "slide", "form"] as const) {
      const parsed = parseAppMessage({
        type: "workspace.open",
        version: V,
        padId: "p",
        kind,
        title: "t",
        content: null,
        key: null,
      });
      expect(parsed?.type === "workspace.open" && parsed.kind).toBe(kind);
    }
    expect(parseAppMessage({ type: "workspace.theme", version: V, resolved: "dark" })).toEqual({
      type: "workspace.theme",
      version: V,
      resolved: "dark",
    });
  });

  it("accepts a useKey (the reconciled key handshake) and drops a malformed one", () => {
    expect(
      parseAppMessage({ type: "workspace.useKey", version: V, padId: "p1", key: "k" }),
    ).toEqual({
      type: "workspace.useKey",
      version: V,
      padId: "p1",
      key: "k",
    });
    // padId and key are both load-bearing — an empty or non-string one is refused so the
    // host never releases CryptPad's callback with a junk key.
    expect(
      parseAppMessage({ type: "workspace.useKey", version: V, padId: "", key: "k" }),
    ).toBeNull();
    expect(
      parseAppMessage({ type: "workspace.useKey", version: V, padId: "p1", key: "" }),
    ).toBeNull();
    expect(
      parseAppMessage({ type: "workspace.useKey", version: V, padId: "p1", key: 5 }),
    ).toBeNull();
  });

  it("FAILS CLOSED on an unknown version", () => {
    expect(
      parseAppMessage({
        type: "workspace.open",
        version: V + 1,
        padId: "p",
        kind: "doc",
        title: "t",
        content: null,
        key: null,
      }),
    ).toBeNull();
  });

  it("drops malformed opens and themes", () => {
    const base = {
      type: "workspace.open",
      version: V,
      padId: "p",
      kind: "doc",
      title: "t",
      content: null,
      key: null,
    };
    expect(parseAppMessage({ ...base, padId: "" })).toBeNull();
    expect(parseAppMessage({ ...base, kind: "bogus" })).toBeNull();
    expect(parseAppMessage({ ...base, title: 5 })).toBeNull();
    expect(parseAppMessage({ ...base, content: "not-bytes" })).toBeNull();
    expect(parseAppMessage({ ...base, key: 5 })).toBeNull();
    expect(parseAppMessage({ type: "workspace.theme", version: V, resolved: "sepia" })).toBeNull();
    expect(parseAppMessage({ type: "workspace.unknown", version: V })).toBeNull();
    expect(parseAppMessage(null)).toBeNull();
  });
});
