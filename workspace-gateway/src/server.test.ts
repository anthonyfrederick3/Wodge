import { describe, it, expect, vi } from "vitest";
import {
  createHandler,
  parseGrantPrincipal,
  parseRevokePrincipal,
  type HandlerDeps,
} from "./server.js";
import { createFakeStore } from "./fake-store.js";
import { createTickets } from "./ticket.js";
import type { Resolvers } from "./acl.js";
import { hashShareToken } from "./crypto.js";

const KEY = Buffer.alloc(32, 5);
const OWNER = "@owner:agency.gov";
const ALICE = "@alice:agency.gov";

const setup = (over: Partial<HandlerDeps> = {}) => {
  const store = createFakeStore();
  const tickets = createTickets(KEY);
  const resolvers: Resolvers = { isJoined: async () => false, groupsOf: async () => [] };
  const deps: HandlerDeps = {
    store,
    tickets,
    resolvers,
    verifyMatrixToken: async (t) => (t === "good" ? OWNER : null),
    appOrigin: "https://app.test",
    linkSharingEnabled: false,
    audit: () => {},
    newId: () => "doc-1",
    ...over,
  };
  return { store, tickets, deps, handler: createHandler(deps) };
};

const call = async (
  handler: ReturnType<typeof createHandler>,
  {
    method = "GET",
    path = "/workspace/docs",
    auth = undefined as string | undefined,
    body = "",
    headers = {} as Record<string, string>,
  } = {},
) => {
  let code = 0;
  const out: string[] = [];
  const req = Object.assign(
    (async function* () {
      if (body !== "") yield Buffer.from(body);
    })(),
    {
      method,
      url: path,
      headers: { ...(auth === undefined ? {} : { authorization: auth }), ...headers },
    },
  );
  const res = {
    writeHead(c: number) {
      code = c;
    },
    end(s?: string) {
      if (s !== undefined) out.push(s);
    },
  };
  await handler(req as never, res as never);
  return { code, body: out.join(""), json: () => JSON.parse(out.join("") || "null") };
};

describe("session mint", () => {
  it("exchanges a valid Matrix token for a ticket", async () => {
    const { handler } = setup();
    const r = await call(handler, {
      method: "POST",
      path: "/workspace/_gateway/session",
      auth: "Bearer good",
    });
    expect(r.code).toBe(200);
    expect(typeof r.json().ticket).toBe("string");
  });

  it("rejects an invalid Matrix token", async () => {
    const { handler } = setup();
    const r = await call(handler, {
      method: "POST",
      path: "/workspace/_gateway/session",
      auth: "Bearer bad",
    });
    expect(r.code).toBe(401);
  });

  it("returns 503, not 401, when the homeserver cannot be asked", async () => {
    const { handler } = setup({
      verifyMatrixToken: async () => {
        throw new Error("down");
      },
    });
    const r = await call(handler, {
      method: "POST",
      path: "/workspace/_gateway/session",
      auth: "Bearer good",
    });
    expect(r.code).toBe(503);
  });

  it("requires a ticket everywhere else", async () => {
    const { handler } = setup();
    expect((await call(handler, { path: "/workspace/docs" })).code).toBe(401);
  });
});

describe("documents", () => {
  const ticketFor = (user: string) => `Bearer ${createTickets(KEY).issue({ userId: user }).token}`;

  it("creates and opens a document as its owner", async () => {
    const { handler } = setup();
    const created = await call(handler, {
      method: "POST",
      path: "/workspace/docs",
      auth: ticketFor(OWNER),
      body: JSON.stringify({ kind: "doc", title: "Plan", sessionKey: "sk-1" }),
    });
    expect(created.code).toBe(201);
    const opened = await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(OWNER) });
    expect(opened.code).toBe(200);
    expect(opened.json().capability).toBe("edit");
    expect(opened.json().sessionKey).toBe("sk-1");
  });

  it("refuses a stranger with no ACL row", async () => {
    const { handler, store } = setup();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    const r = await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) });
    expect(r.code).toBe(403);
  });

  it("lets a view-granted user read but NOT save", async () => {
    const { handler, store } = setup();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "user", mxid: ALICE }, "view", OWNER);
    expect(
      (await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) })).code,
    ).toBe(200);
    const save = await call(handler, {
      method: "PUT",
      path: "/workspace/docs/doc-1",
      auth: ticketFor(ALICE),
      body: "new",
    });
    expect(save.code).toBe(403);
  });

  // Codex round 3: freshness on release alone lets a revoked client keep saving.
  it("stops a revoked editor from saving on the very next write", async () => {
    const { handler, store } = setup();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "user", mxid: ALICE }, "edit", OWNER);
    expect(
      (
        await call(handler, {
          method: "PUT",
          path: "/workspace/docs/doc-1",
          auth: ticketFor(ALICE),
          body: "a",
        })
      ).code,
    ).toBe(200);
    await store.revoke("doc-1", { kind: "user", mxid: ALICE }, OWNER);
    expect(
      (
        await call(handler, {
          method: "PUT",
          path: "/workspace/docs/doc-1",
          auth: ticketFor(ALICE),
          body: "b",
        })
      ).code,
    ).toBe(403);
  });

  it("re-authorises on EVERY write, not once per session", async () => {
    const listAcl = vi.fn(async () => []);
    const { handler, store } = setup();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    store.listAcl = listAcl as never;
    await call(handler, {
      method: "PUT",
      path: "/workspace/docs/doc-1",
      auth: ticketFor(ALICE),
      body: "a",
    });
    await call(handler, {
      method: "PUT",
      path: "/workspace/docs/doc-1",
      auth: ticketFor(ALICE),
      body: "b",
    });
    expect(listAcl).toHaveBeenCalledTimes(2);
  });

  it("returns a generic retryable 503 when authorization is unavailable", async () => {
    const { handler, store } = setup({
      resolvers: {
        isJoined: async () => {
          throw new Error("homeserver down");
        },
        groupsOf: async () => [],
      },
    });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "room", roomId: "!r" }, "view", OWNER);
    const r = await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) });
    expect(r.code).toBe(503);
    // Must not reveal which principal kind was consulted.
    expect(r.body).not.toMatch(/room|group|member/i);
  });
});

describe("acl management", () => {
  const ticketFor = (user: string) => `Bearer ${createTickets(KEY).issue({ userId: user }).token}`;

  it("is owner-only — an edit grant does not let a grantee re-share", async () => {
    const { handler, store } = setup();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "user", mxid: ALICE }, "edit", OWNER);
    const r = await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/acl",
      auth: ticketFor(ALICE),
      body: JSON.stringify({
        principal: { kind: "user", value: "@eve:x.gov" },
        capability: "edit",
      }),
    });
    expect(r.code).toBe(403);
  });

  it("returns a share token exactly once, and stores only its hash", async () => {
    const { handler, store } = setup({ linkSharingEnabled: true });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    const r = await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/acl",
      auth: ticketFor(OWNER),
      body: JSON.stringify({ principal: { kind: "link" }, capability: "view" }),
    });
    expect(r.code).toBe(201);
    const token = r.json().shareToken as string;
    expect(typeof token).toBe("string");
    const rows = await store.listAcl("doc-1");
    const row = rows[0]!.principal as { tokenHash: string };
    expect(row.tokenHash).toBe(hashShareToken(token));
    expect(row.tokenHash).not.toBe(token);
  });

  it("refuses link sharing when the deployment disables it", async () => {
    const { handler, store } = setup({ linkSharingEnabled: false });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    const r = await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/acl",
      auth: ticketFor(OWNER),
      body: JSON.stringify({ principal: { kind: "link" }, capability: "view" }),
    });
    expect(r.code).toBe(400);
  });

  it("opens a document for a caller presenting a valid share token in a HEADER", async () => {
    const { handler, store } = setup({ linkSharingEnabled: true });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    const granted = await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/acl",
      auth: ticketFor(OWNER),
      body: JSON.stringify({ principal: { kind: "link" }, capability: "view" }),
    });
    const token = granted.json().shareToken as string;
    const opened = await call(handler, {
      path: "/workspace/docs/doc-1",
      auth: ticketFor(ALICE),
      headers: { "x-workspace-share-token": token },
    });
    expect(opened.code).toBe(200);
    // Without the token the same caller has nothing.
    expect(
      (await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) })).code,
    ).toBe(403);
  });
});

describe("parseGrantPrincipal", () => {
  it("rejects an idp-group named rather than identified", () => {
    expect(parseGrantPrincipal({ kind: "idp-group", value: "engineering" }, true)).toEqual({
      error: "idp-group requires a stable group id, not a name or path",
    });
    expect(parseGrantPrincipal({ kind: "idp-group", value: "/engineering" }, true)).toHaveProperty(
      "error",
    );
  });

  it("accepts a stable group uuid", () => {
    const r = parseGrantPrincipal(
      { kind: "idp-group", value: "7ec7ea8d-2a81-496a-b551-01f6365057d6" },
      true,
    );
    expect(r).toHaveProperty("principal");
  });

  it("rejects a malformed mxid, room id and domain", () => {
    expect(parseGrantPrincipal({ kind: "user", value: "alice" }, true)).toHaveProperty("error");
    expect(parseGrantPrincipal({ kind: "room", value: "roomid" }, true)).toHaveProperty("error");
    expect(parseGrantPrincipal({ kind: "domain", value: "not a domain!" }, true)).toHaveProperty(
      "error",
    );
  });

  it("rejects an unknown kind", () => {
    expect(parseGrantPrincipal({ kind: "everyone", value: "*" }, true)).toHaveProperty("error");
  });
});

describe("session key CAS", () => {
  const ticketFor = (user: string) => `Bearer ${createTickets(KEY).issue({ userId: user }).token}`;

  it("adopts a generated key when none is set", async () => {
    const { handler, store } = setup();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "",
    });
    const r = await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/session-key",
      auth: ticketFor(OWNER),
      body: JSON.stringify({ key: "generated-1", expected: null }),
    });
    expect(r.code).toBe(200);
    expect(r.json().sessionKey).toBe("generated-1");
  });

  // Two clients cold-open at once; both generate. They must converge on one key.
  it("makes a concurrent second generator adopt the first key, not overwrite it", async () => {
    const { handler, store } = setup();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "",
    });
    await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/session-key",
      auth: ticketFor(OWNER),
      body: JSON.stringify({ key: "first", expected: null }),
    });
    const second = await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/session-key",
      auth: ticketFor(OWNER),
      body: JSON.stringify({ key: "second", expected: null }),
    });
    expect(second.json().sessionKey).toBe("first");
    expect(await store.getSessionKey("doc-1")).toBe("first");
  });

  it("refuses a viewer — setting the key is a write", async () => {
    const { handler, store } = setup();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "",
    });
    await store.grant("doc-1", { kind: "user", mxid: ALICE }, "view", OWNER);
    const r = await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/session-key",
      auth: ticketFor(ALICE),
      body: JSON.stringify({ key: "sneaky", expected: null }),
    });
    expect(r.code).toBe(403);
  });
});

describe("Codex round 5 regressions", () => {
  const ticketFor = (user: string) => `Bearer ${createTickets(KEY).issue({ userId: user }).token}`;

  // HIGH: revoke used to re-mint a link token and delete a row that never existed,
  // returning {revoked:true} while the live link kept working.
  it("revoking a link actually revokes it", async () => {
    const { handler, store } = setup({ linkSharingEnabled: true });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    const granted = await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/acl",
      auth: ticketFor(OWNER),
      body: JSON.stringify({ principal: { kind: "link" }, capability: "view" }),
    });
    const token = granted.json().shareToken as string;
    const rows = await store.listAcl("doc-1");
    const hash = (rows[0]!.principal as { tokenHash: string }).tokenHash;

    expect(
      (
        await call(handler, {
          path: "/workspace/docs/doc-1",
          auth: ticketFor(ALICE),
          headers: { "x-workspace-share-token": token },
        })
      ).code,
    ).toBe(200);

    await call(handler, {
      method: "DELETE",
      path: "/workspace/docs/doc-1/acl",
      auth: ticketFor(OWNER),
      body: JSON.stringify({ principal: { kind: "link", value: hash } }),
    });

    expect(await store.listAcl("doc-1")).toHaveLength(0);
    expect(
      (
        await call(handler, {
          path: "/workspace/docs/doc-1",
          auth: ticketFor(ALICE),
          headers: { "x-workspace-share-token": token },
        })
      ).code,
    ).toBe(403);
  });

  // MEDIUM: opening asked for "view", so authorize short-circuited and reported
  // `view` to someone whose group row granted `edit` — a read-only editor.
  it("reports the caller's HIGHEST capability on open, not the one it asked for", async () => {
    const { handler, store } = setup({
      resolvers: { isJoined: async () => false, groupsOf: async () => ["g-1"] },
    });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "domain", server: "agency.gov" }, "view", OWNER);
    await store.grant("doc-1", { kind: "idp-group", groupId: "g-1" }, "edit", OWNER);
    const r = await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) });
    expect(r.code).toBe(200);
    expect(r.json().capability).toBe("edit");
  });

  it("refuses an edit link — a link grants view only", async () => {
    const { handler, store } = setup({ linkSharingEnabled: true });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    const r = await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/acl",
      auth: ticketFor(OWNER),
      body: JSON.stringify({ principal: { kind: "link" }, capability: "edit" }),
    });
    expect(r.code).toBe(400);
    expect(await store.listAcl("doc-1")).toHaveLength(0);
  });

  it("validates a link's domain restriction like any other server name", async () => {
    const { handler, store } = setup({ linkSharingEnabled: true });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    const r = await call(handler, {
      method: "POST",
      path: "/workspace/docs/doc-1/acl",
      auth: ticketFor(OWNER),
      body: JSON.stringify({
        principal: { kind: "link", domain: "not a domain!" },
        capability: "view",
      }),
    });
    expect(r.code).toBe(400);
  });
});

describe("Codex round 6 regressions", () => {
  const ticketFor = (user: string) => `Bearer ${createTickets(KEY).issue({ userId: user }).token}`;

  // A link named for revoke must be taken as a stored hash, never re-minted.
  it("parseRevokePrincipal does not mint — the value IS the stored hash", () => {
    const r = parseRevokePrincipal({ kind: "link", value: "stored-hash" });
    expect(r).toEqual({ principal: { kind: "link", tokenHash: "stored-hash" } });
    expect(r).not.toHaveProperty("shareToken");
  });

  it("parseGrantPrincipal mints and never echoes the caller's value", () => {
    const r = parseGrantPrincipal({ kind: "link", value: "attacker-chosen" }, true);
    expect(r).toHaveProperty("shareToken");
    if ("principal" in r && r.principal.kind === "link") {
      expect(r.principal.tokenHash).not.toBe("attacker-chosen");
    }
  });

  // A room's document list is for that room's MEMBERS. Otherwise a caller who can
  // see a document another way learns it is shared into a room they are not in.
  it("refuses ?room= for a room the caller is not joined to", async () => {
    const { handler, store } = setup({
      resolvers: { isJoined: async () => false, groupsOf: async () => [] },
    });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "domain", server: "agency.gov" }, "view", OWNER);
    await store.grant("doc-1", { kind: "room", roomId: "!sensitive" }, "view", OWNER);
    const r = await call(handler, {
      path: "/workspace/docs?room=!sensitive",
      auth: ticketFor(ALICE),
    });
    expect(r.code).toBe(403);
  });

  it("allows ?room= for a room the caller IS joined to", async () => {
    const { handler, store } = setup({
      resolvers: { isJoined: async () => true, groupsOf: async () => [] },
    });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "room", roomId: "!team" }, "view", OWNER);
    const r = await call(handler, { path: "/workspace/docs?room=!team", auth: ticketFor(ALICE) });
    expect(r.code).toBe(200);
    expect(r.json().documents).toHaveLength(1);
  });

  // Reporting the true max must not cost known access when the IdP is unreachable.
  it("still opens at view when the IdP is down and only the UPGRADE needed it", async () => {
    const { handler, store } = setup({
      resolvers: {
        isJoined: async () => false,
        groupsOf: async () => {
          throw new Error("idp down");
        },
      },
    });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "domain", server: "agency.gov" }, "view", OWNER);
    await store.grant("doc-1", { kind: "idp-group", groupId: "g-1" }, "edit", OWNER);
    const r = await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) });
    expect(r.code).toBe(200);
    expect(r.json().capability).toBe("view");
  });

  it("still 503s when the IdP is down and the group row was the ONLY access", async () => {
    const { handler, store } = setup({
      resolvers: {
        isJoined: async () => false,
        groupsOf: async () => {
          throw new Error("idp down");
        },
      },
    });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "idp-group", groupId: "g-1" }, "edit", OWNER);
    const r = await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) });
    expect(r.code).toBe(503);
  });

  it("still reports edit when the IdP is up", async () => {
    const { handler, store } = setup({
      resolvers: { isJoined: async () => false, groupsOf: async () => ["g-1"] },
    });
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "domain", server: "agency.gov" }, "view", OWNER);
    await store.grant("doc-1", { kind: "idp-group", groupId: "g-1" }, "edit", OWNER);
    const r = await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) });
    expect(r.json().capability).toBe("edit");
  });
});

describe("Codex round 7 regressions", () => {
  const ticketFor = (user: string) => `Bearer ${createTickets(KEY).issue({ userId: user }).token}`;

  /** A store whose ACL is emptied the SECOND time it is read — a revoke between passes. */
  const revokingStore = () => {
    const store = createFakeStore();
    let reads = 0;
    const real = store.listAcl.bind(store);
    store.listAcl = async (docId: string) => {
      reads += 1;
      return reads === 1 ? real(docId) : [];
    };
    return store;
  };

  // The second pass is FRESHER. A definite denial from it must win, not be
  // discarded in favour of the grant the first pass saw.
  it("refuses when access is revoked between the two grading passes", async () => {
    const store = revokingStore();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "domain", server: "agency.gov" }, "view", OWNER);
    const handler = createHandler({
      store,
      tickets: createTickets(KEY),
      resolvers: { isJoined: async () => false, groupsOf: async () => [] },
      verifyMatrixToken: async () => OWNER,
      appOrigin: "https://app.test",
      linkSharingEnabled: false,
      audit: () => {},
    });
    const r = await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) });
    expect(r.code).toBe(403);
    expect(r.body).not.toContain("sessionKey");
  });

  // A non-authorization failure in the upgrade is a real failure, not a downgrade.
  it("does not silently downgrade to view when the upgrade throws a non-authorization error", async () => {
    const store = createFakeStore();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "domain", server: "agency.gov" }, "view", OWNER);
    let reads = 0;
    const real = store.listAcl.bind(store);
    store.listAcl = async (docId: string) => {
      reads += 1;
      if (reads > 1) throw new Error("store exploded");
      return real(docId);
    };
    const handler = createHandler({
      store,
      tickets: createTickets(KEY),
      resolvers: { isJoined: async () => false, groupsOf: async () => [] },
      verifyMatrixToken: async () => OWNER,
      appOrigin: "https://app.test",
      linkSharingEnabled: false,
      audit: () => {},
    });
    const r = await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) });
    expect(r.code).toBe(500);
  });

  it("still degrades to view when the upgrade is genuinely undetermined", async () => {
    const store = createFakeStore();
    await store.createDocument({
      docId: "doc-1",
      ownerMxid: OWNER,
      kind: "doc",
      title: "T",
      sessionKey: "sk",
    });
    await store.grant("doc-1", { kind: "domain", server: "agency.gov" }, "view", OWNER);
    await store.grant("doc-1", { kind: "idp-group", groupId: "g-1" }, "edit", OWNER);
    const handler = createHandler({
      store,
      tickets: createTickets(KEY),
      resolvers: {
        isJoined: async () => false,
        groupsOf: async () => {
          throw new Error("idp down");
        },
      },
      verifyMatrixToken: async () => OWNER,
      appOrigin: "https://app.test",
      linkSharingEnabled: false,
      audit: () => {},
    });
    const r = await call(handler, { path: "/workspace/docs/doc-1", auth: ticketFor(ALICE) });
    expect(r.code).toBe(200);
    expect(r.json().capability).toBe("view");
  });
});
