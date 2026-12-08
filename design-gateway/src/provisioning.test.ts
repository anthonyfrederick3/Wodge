import { describe, expect, it, vi } from "vitest";
import { createProvisioner, ProvisioningError } from "./provisioning.js";

const HS = "https://hs.example";
const TOKEN = "design-svc-token";
const ROOM = "!room:example.org";

/** A fetch double that answers join/sync per the scripted handlers. */
const fetchDouble = (handlers: {
  join?: (roomId: string) => { status: number };
  sync?: () => { status: number; body?: unknown };
}) =>
  vi.fn(async (url: string) => {
    const u = String(url);
    if (u.includes("/join")) {
      const roomId = decodeURIComponent(/rooms\/([^/]+)\/join/.exec(u)![1]!);
      const { status } = handlers.join?.(roomId) ?? { status: 200 };
      return { ok: status >= 200 && status < 300, status } as Response;
    }
    if (u.includes("/sync")) {
      const { status, body } = handlers.sync?.() ?? { status: 200, body: {} };
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body ?? {},
      } as Response;
    }
    throw new Error(`unexpected url ${u}`);
  }) as unknown as typeof fetch;

describe("ensureJoined", () => {
  it("accepts an invite and reports joined", async () => {
    const fetchImpl = fetchDouble({ join: () => ({ status: 200 }) });
    const p = createProvisioner({ homeserver: HS, serviceToken: TOKEN, fetchImpl });
    expect(await p.ensureJoined(ROOM)).toBe("joined");
  });

  it("reports no-invite on a 403 (a private room with nothing to accept)", async () => {
    const fetchImpl = fetchDouble({ join: () => ({ status: 403 }) });
    const p = createProvisioner({ homeserver: HS, serviceToken: TOKEN, fetchImpl });
    expect(await p.ensureJoined(ROOM)).toBe("no-invite");
  });

  it("throws on a transient fault so the caller retries, never denies", async () => {
    const fetchImpl = fetchDouble({ join: () => ({ status: 502 }) });
    const p = createProvisioner({ homeserver: HS, serviceToken: TOKEN, fetchImpl });
    await expect(p.ensureJoined(ROOM)).rejects.toThrow(/502/);
  });

  it("collapses concurrent first-opens of one room into a single join", async () => {
    const fetchImpl = fetchDouble({ join: () => ({ status: 200 }) });
    const p = createProvisioner({ homeserver: HS, serviceToken: TOKEN, fetchImpl });
    const [a, b, c] = await Promise.all([
      p.ensureJoined(ROOM),
      p.ensureJoined(ROOM),
      p.ensureJoined(ROOM),
    ]);
    expect([a, b, c]).toEqual(["joined", "joined", "joined"]);
    // Three callers, ONE network join.
    expect((fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(1);
  });

  it("does not answer a later attempt from the settled promise", async () => {
    let n = 0;
    const fetchImpl = fetchDouble({ join: () => ({ status: 200, n: n++ }) as { status: number } });
    const p = createProvisioner({ homeserver: HS, serviceToken: TOKEN, fetchImpl });
    await p.ensureJoined(ROOM);
    await p.ensureJoined(ROOM);
    // Two separate (non-overlapping) attempts each hit the network.
    expect((fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(2);
  });
});

describe("sweepInvites (background recovery)", () => {
  const inviteSync = (rooms: string[]) => ({
    status: 200,
    body: { rooms: { invite: Object.fromEntries(rooms.map((r) => [r, {}])) } },
  });

  it("joins every pending invite the sync reports", async () => {
    const joined: string[] = [];
    const fetchImpl = fetchDouble({
      sync: () => inviteSync(["!a:x", "!b:x"]),
      join: (roomId) => {
        joined.push(roomId);
        return { status: 200 };
      },
    });
    const p = createProvisioner({ homeserver: HS, serviceToken: TOKEN, fetchImpl });
    await p.sweepInvites();
    expect(joined.sort()).toEqual(["!a:x", "!b:x"]);
  });

  it("skips the tick when the sync itself fails (no answer is not 'nothing')", async () => {
    const joined: string[] = [];
    const fetchImpl = fetchDouble({
      sync: () => ({ status: 503 }),
      join: (roomId) => {
        joined.push(roomId);
        return { status: 200 };
      },
    });
    const p = createProvisioner({ homeserver: HS, serviceToken: TOKEN, fetchImpl });
    await p.sweepInvites();
    expect(joined).toEqual([]);
  });

  it("recovers after a restart: a fresh instance re-discovers invites with no stored cursor", async () => {
    // Simulate a gateway restart by constructing a brand-new provisioner (no
    // carried state). The homeserver still holds the invite, so the first sweep
    // finds and joins it — the property that makes recovery restart-safe.
    const joined: string[] = [];
    const fetchImpl = fetchDouble({
      sync: () => inviteSync(["!survivor:x"]),
      join: (roomId) => {
        joined.push(roomId);
        return { status: 200 };
      },
    });
    const fresh = createProvisioner({ homeserver: HS, serviceToken: TOKEN, fetchImpl });
    await fresh.sweepInvites();
    expect(joined).toEqual(["!survivor:x"]);
  });
});

describe("ProvisioningError", () => {
  it("names the room and is matchable by name across module boundaries", () => {
    const err = new ProvisioningError(ROOM);
    expect(err.name).toBe("ProvisioningError");
    expect(err.roomId).toBe(ROOM);
    expect(err.message).toContain(ROOM);
  });
});
