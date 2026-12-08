import { describe, expect, it, vi } from "vitest";
import { ensureDocumentsService } from "./room-service";

const ROOM = "!room:agency.gov";
const SERVICE = "@workspace-sync:agency.gov";

describe("ensureDocumentsService", () => {
  it("invites the service only when it is absent", async () => {
    const inviteUser = vi.fn(() => Promise.resolve());
    await ensureDocumentsService(
      { getMembership: () => Promise.resolve("join"), inviteUser },
      ROOM,
      SERVICE,
    );
    expect(inviteUser).not.toHaveBeenCalled();
    await ensureDocumentsService(
      { getMembership: () => Promise.resolve(null), inviteUser },
      ROOM,
      SERVICE,
    );
    expect(inviteUser).toHaveBeenCalledWith(ROOM, SERVICE);
  });

  it("accepts an invite someone else sent first", async () => {
    const getMembership = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("invite");
    const inviteUser = () => Promise.reject(new Error("already in the room"));
    await expect(
      ensureDocumentsService({ getMembership, inviteUser }, ROOM, SERVICE),
    ).resolves.toBeUndefined();
  });

  it("explains when the service cannot be added", async () => {
    const layer = {
      getMembership: () => Promise.resolve(null),
      inviteUser: () => Promise.reject(new Error("forbidden")),
    };
    await expect(ensureDocumentsService(layer, ROOM, SERVICE)).rejects.toThrow("Ask a room admin");
  });
});
