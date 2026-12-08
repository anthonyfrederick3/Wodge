import { describe, it, expect, vi } from "vitest";
import { createWorkspaceGatewayClient } from "./workspace-gateway-client";
import { DataLayerError } from "./errors";

/**
 * The workspace gateway client, tested against a fetch that never leaves the process.
 *
 * Most of what is asserted here is doctrine rather than plumbing: a 503 is a FAILURE
 * and must stay retryable, a 403 is a REFUSAL and must not; the share token rides a
 * header so it cannot reach an access log; and the Matrix access token is presented
 * to the mint endpoint alone. Each of those is a rule a plausible refactor breaks
 * silently, because the happy path looks identical either way.
 */

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

/** The URL a fetch was called with, however the caller expressed it. */
const hrefOf = (url: string | URL | Request): string =>
  typeof url === "string" ? url : url instanceof URL ? url.href : url.url;

/** The request body as the string we always send it as. */
const bodyOf = (call: Call | undefined): string =>
  typeof call?.init.body === "string" ? call.init.body : "";

/** A fetch whose responses are queued, recording exactly what it was asked for. */
function harness(responses: { status: number; body?: unknown }[]) {
  const calls: Call[] = [];
  const queue = [...responses];
  const fetchImpl = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    const href = hrefOf(url);
    calls.push({ url: href, init: init ?? {} });
    const next = queue.shift();
    if (next === undefined) throw new Error(`unexpected fetch: ${href}`);
    return Promise.resolve({
      status: next.status,
      ok: next.status >= 200 && next.status < 300,
      json: () => Promise.resolve(next.body),
    } as Response);
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const TICKET = { status: 200, body: { ticket: "tkt-1", expiresAt: 10 * 60_000 } };

const clientWith = (
  responses: { status: number; body?: unknown }[],
  overrides: { accessToken?: () => string | null; now?: () => number } = {},
) => {
  const { calls, fetchImpl } = harness(responses);
  const client = createWorkspaceGatewayClient({
    origin: "https://workspace.test",
    accessToken: overrides.accessToken ?? (() => "syt_matrix_token"),
    fetchImpl,
    now: overrides.now ?? (() => 0),
  });
  return { calls, client };
};

/** Asserts a rejection is a DataLayerError with the given code, returning it. */
const rejectsWith = async (promise: Promise<unknown>, code: string): Promise<DataLayerError> => {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DataLayerError);
  expect((err as DataLayerError).code).toBe(code);
  return err as DataLayerError;
};

describe("minting the gateway ticket", () => {
  it("presents the Matrix access token ONCE, to the mint endpoint alone", async () => {
    const { calls, client } = clientWith([TICKET, { status: 200, body: { documents: [] } }]);
    await client.listDocs();

    expect(calls[0]?.url).toBe("https://workspace.test/workspace/_gateway/session");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(
      "Bearer syt_matrix_token",
    );
    // The doc request carries the TICKET, not the Matrix token — the token never
    // leaves the data layer.
    const docHeaders = calls[1]?.init.headers as Record<string, string>;
    expect(docHeaders.authorization).toBe("Bearer tkt-1");
    expect(JSON.stringify(calls[1])).not.toContain("syt_matrix_token");
  });

  it("reuses a live ticket instead of minting per call", async () => {
    const { calls, client } = clientWith([
      TICKET,
      { status: 200, body: { documents: [] } },
      { status: 200, body: { documents: [] } },
    ]);
    await client.listDocs();
    await client.listDocs();
    expect(calls.filter((c) => c.url.endsWith("/_gateway/session"))).toHaveLength(1);
  });

  it("re-mints once the ticket is inside the refresh margin", async () => {
    // Expiry 10 min out, margin 60s: a clock at 9m30s must re-mint rather than
    // send a ticket that could lapse in flight.
    let clock = 0;
    const { calls, client } = clientWith(
      [
        TICKET,
        { status: 200, body: { documents: [] } },
        { status: 200, body: { ticket: "tkt-2", expiresAt: 20 * 60_000 } },
        { status: 200, body: { documents: [] } },
      ],
      { now: () => clock },
    );
    await client.listDocs();
    clock = 9 * 60_000 + 30_000;
    await client.listDocs();

    expect(calls.filter((c) => c.url.endsWith("/_gateway/session"))).toHaveLength(2);
    expect((calls[3]?.init.headers as Record<string, string>).authorization).toBe("Bearer tkt-2");
  });

  it("refuses to mint when signed out, without reaching the network", async () => {
    const { calls, client } = clientWith([], { accessToken: () => null });
    await rejectsWith(client.listDocs(), "NotAuthenticated");
    expect(calls).toHaveLength(0);
  });

  it("maps a rejected token to NotAuthenticated", async () => {
    const { client } = clientWith([{ status: 401 }]);
    await rejectsWith(client.listDocs(), "NotAuthenticated");
  });

  it("maps an unavailable gateway to a RECOVERABLE error", async () => {
    const { client } = clientWith([{ status: 500 }]);
    const err = await rejectsWith(client.listDocs(), "NetworkError");
    expect(err.recoverable).toBe(true);
  });
});

describe("a failure is not a denial", () => {
  it("maps 503 to a RECOVERABLE NetworkError, never Forbidden", async () => {
    // The gateway returns 503 when it could not DETERMINE authorization — an
    // unreachable homeserver, identity-link or IdP. Reporting that as Forbidden
    // would tell the user they lack access when nobody ever decided that, and
    // would stop a caller retrying something that is merely broken.
    const { client } = clientWith([TICKET, { status: 503 }]);
    const err = await rejectsWith(client.openDoc("doc-1"), "NetworkError");
    expect(err.recoverable).toBe(true);
  });

  it("maps 403 to a NON-recoverable Forbidden", async () => {
    // The mirror image: a real refusal must not invite a retry loop.
    const { client } = clientWith([TICKET, { status: 403 }]);
    const err = await rejectsWith(client.openDoc("doc-1"), "Forbidden");
    expect(err.recoverable).toBe(false);
  });

  it("maps a thrown fetch to a RECOVERABLE NetworkError", async () => {
    let first = true;
    const fetchImpl = vi.fn(() => {
      if (first) {
        first = false;
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve(TICKET.body),
        } as Response);
      }
      throw new TypeError("Failed to fetch");
    });
    const client = createWorkspaceGatewayClient({
      origin: "https://workspace.test",
      accessToken: () => "syt_matrix_token",
      fetchImpl,
      now: () => 0,
    });
    const err = await rejectsWith(client.listDocs(), "NetworkError");
    expect(err.recoverable).toBe(true);
  });

  it("maps 404 to NotFound", async () => {
    const { client } = clientWith([TICKET, { status: 404 }]);
    await rejectsWith(client.openDoc("missing"), "NotFound");
  });

  it("maps any other non-ok status to ServerError, naming the status", async () => {
    const { client } = clientWith([TICKET, { status: 418 }]);
    const err = await rejectsWith(client.listDocs(), "ServerError");
    expect(err.message).toContain("418");
  });

  it("drops the ticket on a mid-flight 401 so the next call re-mints", async () => {
    const { calls, client } = clientWith([
      TICKET,
      { status: 401 },
      { status: 200, body: { ticket: "tkt-2", expiresAt: 10 * 60_000 } },
      { status: 200, body: { documents: [] } },
    ]);
    await rejectsWith(client.listDocs(), "NotAuthenticated");
    await client.listDocs();

    expect(calls.filter((c) => c.url.endsWith("/_gateway/session"))).toHaveLength(2);
    expect((calls[3]?.init.headers as Record<string, string>).authorization).toBe("Bearer tkt-2");
  });
});

describe("the share token", () => {
  const OPENED = {
    docId: "d",
    title: "t",
    kind: "doc",
    capability: "view",
    sessionKey: null,
    content: null,
  };

  it("rides a header, never the path or query string", async () => {
    // A token in a URL reaches access logs, Referer headers and browser history.
    const { calls, client } = clientWith([TICKET, { status: 200, body: OPENED }]);
    await client.openDoc("doc-1", "share-secret");

    expect(calls[1]?.url).toBe("https://workspace.test/workspace/docs/doc-1");
    expect(calls[1]?.url).not.toContain("share-secret");
    expect((calls[1]?.init.headers as Record<string, string>)["x-workspace-share-token"]).toBe(
      "share-secret",
    );
  });

  it("is absent from the headers when no token was supplied", async () => {
    const { calls, client } = clientWith([TICKET, { status: 200, body: OPENED }]);
    await client.openDoc("doc-1");
    expect(calls[1]?.init.headers as Record<string, string>).not.toHaveProperty(
      "x-workspace-share-token",
    );
  });
});

describe("document requests", () => {
  it("asks the GATEWAY to filter by room, url-encoding the id", async () => {
    // The filter is applied server-side on purpose: only an owner may read an ACL,
    // so a client must not be able to infer which documents a room holds.
    const { calls, client } = clientWith([TICKET, { status: 200, body: { documents: [] } }]);
    await client.listDocs("!ops plan:agency.gov");
    expect(calls[1]?.url).toBe(
      "https://workspace.test/workspace/docs?room=!ops%20plan%3Aagency.gov",
    );
  });

  it("omits the query entirely when no room is named", async () => {
    const { calls, client } = clientWith([TICKET, { status: 200, body: { documents: [] } }]);
    await client.listDocs();
    expect(calls[1]?.url).toBe("https://workspace.test/workspace/docs");
  });

  it("returns the documents the gateway listed", async () => {
    const doc = {
      docId: "d1",
      kind: "doc",
      title: "Ops plan",
      lifecycle: "active",
      owner: "@ana:agency.gov",
      updatedAt: 5,
    };
    const { client } = clientWith([TICKET, { status: 200, body: { documents: [doc] } }]);
    await expect(client.listDocs()).resolves.toEqual([doc]);
  });

  it("decodes base64 content into bytes on open", async () => {
    const { client } = clientWith([
      TICKET,
      {
        status: 200,
        body: {
          docId: "d1",
          title: "Ops plan",
          kind: "sheet",
          capability: "edit",
          sessionKey: "key-1",
          content: btoa("PK"),
        },
      },
    ]);
    const opened = await client.openDoc("d1");
    expect(opened.content).toEqual(new Uint8Array([0x50, 0x4b]));
    expect(opened.capability).toBe("edit");
    expect(opened.sessionKey).toBe("key-1");
  });

  it("keeps a null body null rather than decoding it to empty bytes", async () => {
    // A document with no bytes yet is not the same as one whose content is empty:
    // the host has to know to seed a blank template instead of handing the editor
    // a zero-byte file, which hangs it.
    const { client } = clientWith([
      TICKET,
      {
        status: 200,
        body: {
          docId: "d1",
          title: "New doc",
          kind: "doc",
          capability: "edit",
          sessionKey: null,
          content: null,
        },
      },
    ]);
    await expect(client.openDoc("d1")).resolves.toMatchObject({ content: null, sessionKey: null });
  });

  it("creates a document and echoes back what it asked for", async () => {
    const { calls, client } = clientWith([TICKET, { status: 200, body: { docId: "new-1" } }]);
    const created = await client.createDoc("sheet", "Budget", "session-key");

    expect(calls[1]?.init.method).toBe("POST");
    expect(JSON.parse(bodyOf(calls[1]))).toEqual({
      kind: "sheet",
      title: "Budget",
      sessionKey: "session-key",
    });
    expect(created).toMatchObject({ docId: "new-1", kind: "sheet", title: "Budget" });
  });

  it("PUTs saved bytes as a binary body", async () => {
    const { calls, client } = clientWith([TICKET, { status: 204 }]);
    await client.saveDoc("d1", new Uint8Array([1, 2, 3]));
    expect(calls[1]?.init.method).toBe("PUT");
    expect((calls[1]?.init.headers as Record<string, string>)["content-type"]).toBe(
      "application/octet-stream",
    );
  });

  it("carries the share token on a save, so a link editor can write", async () => {
    const { calls, client } = clientWith([TICKET, { status: 204 }]);
    await client.saveDoc("d1", new Uint8Array([1]), "share-secret");
    expect((calls[1]?.init.headers as Record<string, string>)["x-workspace-share-token"]).toBe(
      "share-secret",
    );
  });

  it("sends the PREVIOUS key with a new one, so the swap is compare-and-swap", async () => {
    // Two clients seeding a key at once must not silently clobber each other: the
    // gateway compares `expected` against what it holds.
    const { calls, client } = clientWith([TICKET, { status: 200, body: { sessionKey: "k2" } }]);
    await expect(client.setSessionKey("d1", "k2", "k1")).resolves.toBe("k2");
    expect(JSON.parse(bodyOf(calls[1]))).toEqual({ key: "k2", expected: "k1" });
  });

  it("sends a null expectation when seeding the FIRST key", async () => {
    const { calls, client } = clientWith([TICKET, { status: 200, body: { sessionKey: "k1" } }]);
    await client.setSessionKey("d1", "k1", null);
    expect(JSON.parse(bodyOf(calls[1]))).toEqual({ key: "k1", expected: null });
  });

  it("PATCHes only the fields the caller named", async () => {
    const { calls, client } = clientWith([TICKET, { status: 204 }]);
    await client.update("d1", { lifecycle: "archived" });
    expect(calls[1]?.init.method).toBe("PATCH");
    expect(JSON.parse(bodyOf(calls[1]))).toEqual({ lifecycle: "archived" });
  });

  it("treats 204 as success with no body to parse", async () => {
    const { client } = clientWith([TICKET, { status: 204 }]);
    await expect(client.update("d1", { title: "Renamed" })).resolves.toBeUndefined();
  });
});

describe("the access list", () => {
  it("lists the entries the gateway returned", async () => {
    const acl = [{ principal: { kind: "user", value: "@ana:agency.gov" }, capability: "edit" }];
    const { client } = clientWith([TICKET, { status: 200, body: { acl } }]);
    await expect(client.listAcl("d1")).resolves.toEqual(acl);
  });

  it("grants by POSTing the principal and capability", async () => {
    const { calls, client } = clientWith([TICKET, { status: 200, body: { granted: true } }]);
    const principal = { kind: "idp-group" as const, value: "group-uuid" };
    await client.grant("d1", principal, "view");

    expect(calls[1]?.init.method).toBe("POST");
    expect(JSON.parse(bodyOf(calls[1]))).toEqual({ principal, capability: "view" });
  });

  it("revokes by naming the principal in a DELETE body", async () => {
    // Revoke NAMES an existing row rather than minting anything — the bug this
    // guards is a revoke that quietly created a fresh principal and deleted
    // nothing, leaving the access it claimed to remove fully working.
    const { calls, client } = clientWith([TICKET, { status: 204 }]);
    const principal = { kind: "link" as const, value: "hash-of-token" };
    await client.revoke("d1", principal);

    expect(calls[1]?.init.method).toBe("DELETE");
    expect(JSON.parse(bodyOf(calls[1]))).toEqual({ principal });
  });

  it("url-encodes the document id on every ACL path", async () => {
    const { calls, client } = clientWith([TICKET, { status: 200, body: { acl: [] } }]);
    await client.listAcl("doc/../admin");
    expect(calls[1]?.url).toBe("https://workspace.test/workspace/docs/doc%2F..%2Fadmin/acl");
  });
});
