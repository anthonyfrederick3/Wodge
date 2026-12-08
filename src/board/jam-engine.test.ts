import { createJamSession } from "@chat/engine-jam";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createChatJamConnect, type ChatJamConnectOptions } from "./jam-engine";

vi.mock("@chat/engine-jam", () => ({
  createJamEngine: vi.fn(),
  createJamSession: vi.fn(),
  createLiveDocument: vi.fn(),
  loadExcalidrawSurface: vi.fn(),
}));

type SessionOptions = Parameters<typeof createJamSession>[0];

const open = (options: ChatJamConnectOptions, boardId = "board-a"): SessionOptions => {
  createChatJamConnect(options)(boardId);
  const call = vi.mocked(createJamSession).mock.lastCall;
  if (call === undefined) throw new Error("no jam session was created");
  return call[0];
};

const resolveUrl = async (session: SessionOptions): Promise<string> =>
  typeof session.url === "string" ? session.url : await session.url();

const layerWith = (syncUrl: string | null) => {
  let minted = 0;
  return {
    boardSyncUrl: vi.fn(() => Promise.resolve(syncUrl)),
    boardSyncTicket: vi.fn((boardId: string) => {
      minted += 1;
      return Promise.resolve(`${boardId}-ticket-${String(minted)}`);
    }),
  };
};

describe("createChatJamConnect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses the configured relay without asking the layer", async () => {
    const layer = layerWith("wss://layer.example");
    const session = open({ layer, relayUrl: "https://relay.example/jam//" });

    expect(await resolveUrl(session)).toBe("wss://relay.example/jam");
    expect(layer.boardSyncUrl).not.toHaveBeenCalled();
  });

  it("asks the layer again on every connection attempt", async () => {
    const layer = layerWith("http://first.example/");
    const session = open({ layer });

    expect(await resolveUrl(session)).toBe("ws://first.example");
    layer.boardSyncUrl.mockResolvedValueOnce("http://second.example/");
    expect(await resolveUrl(session)).toBe("ws://second.example");
  });

  it("falls back to the page's own origin when the layer has no relay", async () => {
    const session = open({ layer: layerWith(null) });

    expect(await resolveUrl(session)).toBe(`ws://${window.location.host}/jam-sync`);
  });

  it("mints a fresh ticket for its own board on every attempt", async () => {
    const layer = layerWith(null);
    const session = open({ layer }, "board-b");

    expect(session.boardId).toBe("board-b");
    expect(await session.ticket()).toBe("board-b-ticket-1");
    expect(await session.ticket()).toBe("board-b-ticket-2");
  });
});
