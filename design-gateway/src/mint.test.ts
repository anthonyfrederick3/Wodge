import { describe, expect, it, vi } from "vitest";
import { createIdentities } from "./identity.js";
import { handleMint, type MintDeps } from "./mint.js";
import { createTickets } from "./ticket.js";
import type { GrantLike } from "./grant.js";

const KEY = Buffer.alloc(32, 5);
const USER = "@alice:example.org";
const ROOM = "!room:example.org";
const BOARD = `${ROOM}|b1`;
const FILE = "11111111-1111-1111-1111-111111111111";
const TARGET = {
  fileId: FILE,
  pageId: "22222222-2222-2222-2222-222222222222",
  teamId: "33333333-3333-3333-3333-333333333333",
};

const tickets = createTickets({ key: KEY, ttlMs: 60_000 });

const grant = (over: Partial<GrantLike> = {}): GrantLike => ({
  allowed: true,
  capabilities: new Set(["view", "comment", "export", "inspect", "edit"]),
  canManage: false,
  lifecycle: "active",
  ...over,
});

const deps = (over: Partial<MintDeps> = {}): MintDeps => ({
  tickets,
  identities: createIdentities({
    store: { lookup: async () => undefined, save: async () => {} },
    admin: {
      provision: async (id) => ({ profileId: `p-${id}`, credential: "c" }),
      admit: async () => TARGET,
    },
  }),
  verifyMatrixToken: async () => USER,
  grade: async () => grant(),
  roomOf: () => ROOM,
  resolveBoard: async () => ({ fileId: FILE, mappingVersion: "mv-1" }),
  ...over,
});

const ok = { boardId: BOARD, matrixToken: "matrix-token" };

describe("mint", () => {
  it("issues a ticket bound to the resolved file", async () => {
    const response = await handleMint(deps(), ok);
    expect(response.status).toBe(200);
    const claims = tickets.verify(response.body["ticket"] as string);
    expect(claims).toMatchObject({
      userId: USER,
      boardId: BOARD,
      root: FILE,
      mappingVersion: "mv-1",
    });
  });

  /**
   * The client sends a board id and a Matrix token, nothing else. The file and
   * the capabilities are derived here — a client that could name them would be
   * granting itself access.
   */
  it("derives the file and capabilities server-side, ignoring anything the client might want", async () => {
    const response = await handleMint(deps(), { ...ok, boardId: BOARD });
    const claims = tickets.verify(response.body["ticket"] as string);
    expect(claims.root).toBe(FILE);
    expect([...claims.capabilities].sort()).toEqual([
      "comment",
      "edit",
      "export",
      "inspect",
      "view",
    ]);
  });

  it("returns the mount target and an expiry so the client renews, not re-mints", async () => {
    const response = await handleMint(deps(), ok);
    expect(response.body["target"]).toEqual(TARGET);
    expect(typeof response.body["expiresAt"]).toBe("number");
    expect(response.body["expiresAt"] as number).toBeGreaterThan(0);
  });

  it("provisions the Penpot profile and admits it — the user never signs in to Penpot", async () => {
    const provision = vi.fn(async (id: string) => ({ profileId: `p-${id}`, credential: "c" }));
    const admit = vi.fn(async () => TARGET);
    const identities = createIdentities({
      store: { lookup: async () => undefined, save: async () => {} },
      admin: { provision, admit },
    });
    await handleMint(deps({ identities }), ok);
    expect(provision).toHaveBeenCalledWith(USER);
    expect(admit).toHaveBeenCalledWith(`p-${USER}`, FILE);
  });

  it("never returns a Penpot credential to the caller", async () => {
    const response = await handleMint(deps(), ok);
    // The body is the ticket, its expiry, and the mount target — and nothing
    // that could be a Penpot session. The credential the gateway holds
    // server-side must never appear here.
    expect(Object.keys(response.body).sort()).toEqual(["expiresAt", "target", "ticket"]);
    expect(JSON.stringify(response.body)).not.toContain("credential");
    expect(response.body["target"]).not.toHaveProperty("credential");
  });
});

describe("refusals", () => {
  it("refuses without a Matrix credential", async () => {
    expect((await handleMint(deps(), { ...ok, matrixToken: undefined })).status).toBe(401);
  });

  it("refuses without a board id", async () => {
    expect((await handleMint(deps(), { ...ok, boardId: undefined })).status).toBe(400);
  });

  it("refuses a board id that names no room", async () => {
    expect((await handleMint(deps({ roomOf: () => null }), ok)).status).toBe(400);
  });

  it("answers 401 for a rejected Matrix token", async () => {
    const d = deps({
      verifyMatrixToken: async () => {
        throw Object.assign(new Error("nope"), { code: "invalid-token" });
      },
    });
    expect((await handleMint(d, ok)).status).toBe(401);
  });

  /**
   * A homeserver that could not answer is retryable, not a refusal — the same
   * distinction the proxy makes, and for the same reason.
   */
  it("answers 503, not 401, when the token could not be checked", async () => {
    const d = deps({
      verifyMatrixToken: async () => {
        throw new Error("homeserver down");
      },
    });
    expect((await handleMint(d, ok)).status).toBe(503);
  });

  it("refuses a user with no access to the board", async () => {
    const d = deps({ grade: async () => grant({ allowed: false, capabilities: new Set() }) });
    expect((await handleMint(d, ok)).status).toBe(403);
  });

  it("answers 424 (not a generic 503) when the room has not admitted the design service", async () => {
    // The grade throws a ProvisioningError when the service is not yet in the
    // room and there is no invite to accept. That is a distinct, retryable
    // "being provisioned" state a client should surface as such — matched by
    // name so the mint stays decoupled from the provisioner's module.
    const provisioning = Object.assign(new Error("not admitted"), { name: "ProvisioningError" });
    const d = deps({
      grade: async () => {
        throw provisioning;
      },
    });
    const response = await handleMint(d, ok);
    expect(response.status).toBe(424);
    expect(response.body["error"]).toBe("room-not-provisioned");
  });

  it("still answers 503 for a generic grade outage", async () => {
    const d = deps({
      grade: async () => {
        throw new Error("homeserver hiccup");
      },
    });
    expect((await handleMint(d, ok)).status).toBe(503);
  });

  it("refuses a deleted board without revealing that it existed", async () => {
    const d = deps({ grade: async () => grant({ lifecycle: "deleted" }) });
    const response = await handleMint(d, ok);
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toMatch(/deleted/i);
  });

  it("still mints for an archived board, which is readable", async () => {
    const d = deps({ grade: async () => grant({ lifecycle: "archived" }) });
    expect((await handleMint(d, ok)).status).toBe(200);
  });

  it("answers 503 when the profile could not be prepared", async () => {
    const identities = createIdentities({
      store: { lookup: async () => undefined, save: async () => {} },
      admin: {
        provision: async () => {
          throw new Error("penpot down");
        },
        admit: async () => TARGET,
      },
    });
    expect((await handleMint(deps({ identities }), ok)).status).toBe(503);
  });
});
