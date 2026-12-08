import { describe, it, expect, vi, afterEach } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { EventByType } from "@chat/contracts/events";
import { WebDataLayer } from "./WebDataLayer";

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function roomFake(id: string): Room {
  return {
    roomId: id,
    name: "Room",
    getJoinedMemberCount: () => 1,
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => 1000,
    getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    getAvatarUrl: () => null,
  } as unknown as Room;
}

function loggedInLayer(client: object) {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = SESSION;
  return layer;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WebDataLayer avatar / media", () => {
  it("setRoomAvatar uploads the image and points m.room.avatar at it", async () => {
    const uploadContent = vi.fn().mockResolvedValue({ content_uri: "mxc://agency.gov/abc" });
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => roomFake("!r:agency.gov"),
      uploadContent,
      sendStateEvent,
    });

    await layer.setRoomAvatar("!r:agency.gov", new Blob(["img"], { type: "image/png" }));

    expect(uploadContent).toHaveBeenCalledTimes(1);
    expect(sendStateEvent).toHaveBeenCalledWith(
      "!r:agency.gov",
      "m.room.avatar",
      { url: "mxc://agency.gov/abc" },
      "",
    );
  });

  it("setRoomAvatar emits room.updated for the room (the UI refetches the avatar)", async () => {
    const uploadContent = vi.fn().mockResolvedValue({ content_uri: "mxc://agency.gov/new" });
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => roomFake("!r:agency.gov"),
      uploadContent,
      sendStateEvent,
    });
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (event) => {
      received.push(event);
    });

    await layer.setRoomAvatar("!r:agency.gov", new Blob(["img"], { type: "image/png" }));

    expect(received).toHaveLength(1);
    // The event carries only the room id; the UI invalidates + refetches the
    // room detail to pick up the new avatar (the mxc isn't on the event).
    expect(received[0]?.roomId).toBe("!r:agency.gov");
  });

  it("resolveMedia fetches the authed URL and returns the blob", async () => {
    const blob = new Blob(["bytes"], { type: "image/png" });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(blob) });
    vi.stubGlobal("fetch", fetchMock);
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      mxcUrlToHttp: () => "https://hs/media/abc",
      getAccessToken: () => "tok123",
    });

    const got = await layer.resolveMedia("mxc://agency.gov/abc");

    expect(got).toBe(blob);
    // IL-4: `cache: "no-store"` keeps authed media out of the browser disk cache.
    expect(fetchMock).toHaveBeenCalledWith("https://hs/media/abc", {
      cache: "no-store",
      headers: { Authorization: "Bearer tok123" },
    });
  });

  it("resolveMedia rejects NotFound when the mxc can't be resolved", async () => {
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      mxcUrlToHttp: () => null,
      getAccessToken: () => "tok",
    });
    await expect(layer.resolveMedia("mxc://agency.gov/bad")).rejects.toMatchObject({
      code: "NotFound",
    });
  });
});

describe("WebDataLayer.setProfileAvatar — session races", () => {
  it("does not resurrect a session when logout wins the upload race", async () => {
    // The upload's awaits can outlive the session. Before the fix, the
    // post-await write spread a null session into a fabricated one, flipping a
    // signed-out layer back to "signed in" with a malformed DTO.
    const client = {
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      uploadContent: vi.fn().mockImplementation(async () => {
        await layer.logout();
        return { content_uri: "mxc://agency.gov/late" };
      }),
      setAvatarUrl: vi.fn().mockResolvedValue({}),
      stopClient: () => undefined,
      logout: () => Promise.resolve({}),
    };
    const layer = loggedInLayer(client);

    await layer.setProfileAvatar(new Blob(["img"], { type: "image/png" }));

    // The server-side profile change happened, but the retired session must
    // not write local state: the layer stays signed out.
    await expect(layer.currentSession()).resolves.toBeNull();
  });
});
