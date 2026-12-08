import { describe, expect, it, vi } from "vitest";
import { createRoomJoiner } from "./join.js";

/**
 * The joiner is TOTAL — it answers `true` or `false` and never throws — because
 * both of its callers run inside paths where an escaped rejection has already
 * taken the relay down once. Everything else here is credential hygiene: the
 * service token rides the Authorization header and appears nowhere in the URL.
 */

const HOMESERVER = "https://synapse.example";
const TOKEN = "svc-secret-token";
const ROOM = "!abc:example.org";

const joinerWith = (fetchImpl: typeof fetch) =>
  createRoomJoiner({ homeserverUrl: HOMESERVER, serviceToken: TOKEN, fetchImpl });

const okResponse = () => new Response(JSON.stringify({ room_id: ROOM }), { status: 200 });

describe("createRoomJoiner", () => {
  it("POSTs the v3 join endpoint with the room id encoded and the token in the header", async () => {
    const fetchImpl = vi.fn(async () => okResponse());
    const join = joinerWith(fetchImpl as unknown as typeof fetch);

    await expect(join(ROOM)).resolves.toBe(true);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${HOMESERVER}/_matrix/client/v3/join/${encodeURIComponent(ROOM)}`);
    // The raw room id contains `!` and `:` — neither may reach the path as-is.
    expect(url).not.toContain(ROOM);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    // The credential must never ride the URL, where proxies log it.
    expect(url).not.toContain(TOKEN);
  });

  it("answers false when the homeserver refuses — no pending invite is not an error", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ errcode: "M_FORBIDDEN" }), { status: 403 }),
    );
    const join = joinerWith(fetchImpl as unknown as typeof fetch);

    await expect(join(ROOM)).resolves.toBe(false);
  });

  it("answers false, not a throw, when the homeserver is unreachable", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const join = joinerWith(fetchImpl as unknown as typeof fetch);

    // Total: the callers run where an escaped rejection once killed the relay.
    await expect(join(ROOM)).resolves.toBe(false);
  });
});
