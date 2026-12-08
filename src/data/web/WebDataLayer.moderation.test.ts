import { describe, it, expect, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { WebDataLayer } from "./WebDataLayer";

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const ROOM = "!r:agency.gov";

function loggedInLayer(client: object) {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = SESSION;
  return layer;
}

function clientWithRoom(extra: Record<string, unknown> = {}) {
  const room = { roomId: ROOM };
  return {
    getUserId: () => SESSION.userId,
    getRoom: (id: string) => (id === ROOM ? room : null),
    ...extra,
  };
}

describe("WebDataLayer moderation", () => {
  it("setPowerLevel calls client.setPowerLevel", async () => {
    const setPowerLevel = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer(clientWithRoom({ setPowerLevel }));
    await layer.setPowerLevel(ROOM, "@bob:agency.gov", 50);
    expect(setPowerLevel).toHaveBeenCalledWith(ROOM, "@bob:agency.gov", 50);
  });

  it("kickMember calls client.kick (reason passed; null → undefined)", async () => {
    const kick = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer(clientWithRoom({ kick }));
    await layer.kickMember(ROOM, "@bob:agency.gov", "spam");
    expect(kick).toHaveBeenCalledWith(ROOM, "@bob:agency.gov", "spam");
    await layer.kickMember(ROOM, "@bob:agency.gov", null);
    expect(kick).toHaveBeenLastCalledWith(ROOM, "@bob:agency.gov", undefined);
  });

  it("banMember calls client.ban", async () => {
    const ban = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer(clientWithRoom({ ban }));
    await layer.banMember(ROOM, "@bob:agency.gov", "abuse");
    expect(ban).toHaveBeenCalledWith(ROOM, "@bob:agency.gov", "abuse");
  });

  it("unbanMember calls client.unban", async () => {
    const unban = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer(clientWithRoom({ unban }));
    await layer.unbanMember(ROOM, "@bob:agency.gov");
    expect(unban).toHaveBeenCalledWith(ROOM, "@bob:agency.gov");
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null });
    await expect(
      layer.setPowerLevel("!missing:agency.gov", "@bob:agency.gov", 50),
    ).rejects.toMatchObject({ code: "NotFound" });
    await expect(
      layer.kickMember("!missing:agency.gov", "@bob:agency.gov", null),
    ).rejects.toMatchObject({ code: "NotFound" });
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(layer.banMember(ROOM, "@bob:agency.gov", null)).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });

  it("translates a 403 from the SDK into a clean Forbidden message", async () => {
    const setPowerLevel = vi.fn().mockRejectedValue(
      Object.assign(new Error("[403] M_FORBIDDEN: nope (http://hs/_matrix/…)"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      }),
    );
    const layer = loggedInLayer(clientWithRoom({ setPowerLevel }));
    await expect(layer.setPowerLevel(ROOM, "@bob:agency.gov", 50)).rejects.toMatchObject({
      code: "Forbidden",
      message: "You don't have permission to change this member's role.",
    });
  });

  it("translates a non-HTTP failure into a recoverable NetworkError", async () => {
    const ban = vi.fn().mockRejectedValue(new Error("network down"));
    const layer = loggedInLayer(clientWithRoom({ ban }));
    await expect(layer.banMember(ROOM, "@bob:agency.gov", null)).rejects.toMatchObject({
      code: "NetworkError",
      message: "Couldn't ban this member.",
    });
  });
});
