import { describe, expect, it } from "vitest";
import { createScopeContext, ScopeContextError } from "./scope-context.js";

const KEY = Buffer.alloc(32, 4);
const claims = {
  profileId: "profile-1",
  root: "11111111-1111-1111-1111-111111111111",
  targetFileId: "11111111-1111-1111-1111-111111111111",
  method: "update-file",
};

const context = (over: { now?: () => number; audience?: string; ttlMs?: number } = {}) =>
  createScopeContext({
    key: KEY,
    audience: over.audience ?? "penpot-prod",
    ttlMs: over.ttlMs ?? 10_000,
    ...(over.now ? { now: over.now } : {}),
    randomId: () => "req-1",
  });

describe("issue / verify", () => {
  it("round-trips every binding the media-copy check needs", () => {
    const c = context();
    expect(c.verify(c.issue(claims))).toMatchObject({ ...claims, audience: "penpot-prod" });
  });

  it("refuses a context signed with another key", () => {
    const mine = context();
    const theirs = createScopeContext({
      key: Buffer.alloc(32, 9),
      audience: "penpot-prod",
      ttlMs: 10_000,
    });
    expect(() => mine.verify(theirs.issue(claims))).toThrow(ScopeContextError);
  });

  /**
   * Network placement is not authentication. A context that verified purely
   * because it arrived on the internal network would assume every process that
   * can reach Penpot is honest — the assumption the gateway exists to remove.
   */
  it("refuses a tampered scope", () => {
    const c = context();
    const [body, signature] = c.issue(claims).split(".");
    const payload = JSON.parse(Buffer.from(body!, "base64url").toString()) as Record<
      string,
      unknown
    >;
    const forged = Buffer.from(JSON.stringify({ ...payload, root: "other-file" }), "utf8").toString(
      "base64url",
    );
    expect(() => c.verify(`${forged}.${signature}`)).toThrow(ScopeContextError);
  });

  it("refuses a context minted for another deployment", () => {
    const other = createScopeContext({ key: KEY, audience: "penpot-staging", ttlMs: 10_000 });
    expect(() => context().verify(other.issue(claims))).toThrow(/another deployment/);
  });

  it("refuses an expired context", () => {
    let clock = 0;
    const c = context({ ttlMs: 100, now: () => clock });
    const value = c.issue(claims);
    clock = 101;
    expect(() => c.verify(value)).toThrow(/expired/i);
  });

  it("refuses a key too short to be a secret", () => {
    expect(() => createScopeContext({ key: Buffer.alloc(8), audience: "a", ttlMs: 10 })).toThrow(
      /key/i,
    );
  });

  /**
   * The request id is what stops a context being lifted off one request and
   * replayed on another by the same user against a different file.
   */
  it("carries a distinct request id per issue", () => {
    const c = createScopeContext({ key: KEY, audience: "penpot-prod", ttlMs: 10_000 });
    const a = c.verify(c.issue(claims)).requestId;
    const b = c.verify(c.issue(claims)).requestId;
    expect(a).not.toEqual(b);
  });
});
