import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createFakeBundle } from "@chat/engine-design";
import { describe, expect, it } from "vitest";
import { createChatDesignEngine } from "./design-engine";

/**
 * The design engine's Chat wiring: each board gets its OWN ticket source, so
 * switching boards switches the credential the editor mounts with. The bundle
 * loader is faked — the real one fetches megabytes of ClojureScript — and the
 * layer's `designTicket` is the only thing that can mint, exactly as production.
 */

const targetFor = (boardId: string) => ({
  fileId: `f-${boardId}`,
  pageId: `pg-${boardId}`,
  teamId: `tm-${boardId}`,
});

interface Recording {
  readonly layer: Pick<MatrixDataLayer, "designTicket">;
  readonly minted: string[];
}

const recordingLayer = (): Recording => {
  const minted: string[] = [];
  return {
    minted,
    layer: {
      designTicket: (boardId: string) => {
        minted.push(boardId);
        return Promise.resolve({
          ticket: `t-${boardId}`,
          expiresAt: 2_000_000_000_000,
          target: targetFor(boardId),
        });
      },
    },
  };
};

const mount = async (
  engine: ReturnType<typeof createChatDesignEngine>,
  boardId: string,
): Promise<void> => {
  await engine.mount(document.createElement("div"), {
    boardId,
    capabilities: new Set(["view", "edit"]),
    profile: "desktop",
    onEvent: () => undefined,
  });
  // Flush the loadBundle().then + whenReady (which awaits the mint) + mount.
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("createChatDesignEngine", () => {
  it("mounts a board with the server-derived target its own ticket minted", async () => {
    const { layer, minted } = recordingLayer();
    const bundle = createFakeBundle();
    const engine = createChatDesignEngine({ layer, loadBundle: bundle.load });

    await mount(engine, "board-a");

    expect(minted).toEqual(["board-a"]);
    expect(bundle.mounts()).toMatchObject([
      { boardId: "board-a", fileId: "f-board-a", pageId: "pg-board-a", teamId: "tm-board-a" },
    ]);
  });

  it("gives each board its own ticket source — switching boards switches ownership", async () => {
    const { layer, minted } = recordingLayer();
    const bundle = createFakeBundle();
    const engine = createChatDesignEngine({ layer, loadBundle: bundle.load });

    await mount(engine, "board-a");
    await mount(engine, "board-b");

    // Two distinct mints, one per board — board B never rode board A's ticket.
    expect(minted).toEqual(["board-a", "board-b"]);
    expect(bundle.mounts()).toMatchObject([
      { boardId: "board-a", fileId: "f-board-a", pageId: "pg-board-a", teamId: "tm-board-a" },
      { boardId: "board-b", fileId: "f-board-b", pageId: "pg-board-b", teamId: "tm-board-b" },
    ]);
  });

  it("mints once per board and caches — reopening does not re-mint", async () => {
    const { layer, minted } = recordingLayer();
    const bundle = createFakeBundle();
    const engine = createChatDesignEngine({ layer, loadBundle: bundle.load });

    await mount(engine, "board-a");
    await mount(engine, "board-a");

    // The board's source is reused, so the second open serves the cached ticket.
    expect(minted).toEqual(["board-a"]);
  });
});
