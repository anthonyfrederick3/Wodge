import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { BoardStateEventDTO } from "@chat/contracts/dtos/rooms";
import { createMatrixBoardBindings } from "./matrix-boards";

const ROOM = "!room:example.org";

const ordinary: BoardStateEventDTO = {
  boardId: `${ROOM}|design1`,
  content: {
    kind: "jam",
    title: "Team board",
    lifecycle: "active",
    createdBy: "@fac:example.org",
    createdAt: 1,
    updatedAt: 1,
  },
};

const sessionOwned: BoardStateEventDTO = {
  boardId: `${ROOM}|retro-s1`,
  content: {
    kind: "jam",
    title: "Retro 2026-07-31",
    lifecycle: "active",
    createdBy: "@fac:example.org",
    createdAt: 2,
    updatedAt: 2,
    purpose: "retro",
    sessionId: `${ROOM}|retro-s1:s1`,
  },
};

/**
 * Only what the catalogue paths under test actually reach. The full layer is
 * a large surface; everything else rejecting loudly keeps a test that starts
 * depending on more honest about it.
 */
const layerWith = (events: BoardStateEventDTO[]) => {
  const putCalls: string[] = [];
  const layer = {
    listBoardEvents: () => Promise.resolve(events),
    listBoardThumbnails: () => Promise.resolve([]),
    putBoardEvent: (_room: string, boardId: string) => {
      putCalls.push(boardId);
      return Promise.resolve();
    },
    putBoardThumbnail: () => Promise.resolve(),
    boardsEnabled: () => Promise.resolve(true),
    enableBoards: () => Promise.resolve(),
    canEnableBoards: () => Promise.resolve(true),
    getPowerLevels: () =>
      Promise.resolve({
        defaultUserLevel: 0,
        events: {},
        users: {},
        redact: 50,
        ownLevel: 100,
      }),
    subscribe: () => () => undefined,
  } as unknown as MatrixDataLayer;
  return { layer, putCalls };
};

const bindingsWith = (events: BoardStateEventDTO[]) => {
  const { layer, putCalls } = layerWith(events);
  return {
    putCalls,
    bindings: createMatrixBoardBindings({
      layer,
      userId: "@fac:example.org",
      // Board tier wired (enabled) so the catalogue lists jam boards; the disabled
      // -tier kind-filter has its own dedicated tests below.
      boardServiceUserId: "@jam-sync:example.org",
      uploadMedia: () => Promise.reject(new Error("no uploads expected")),
    }),
  };
};

describe("disabled-tier boards are filtered from the catalogue", () => {
  const jamBoard = { ...ordinary, content: { ...ordinary.content, kind: "jam" as const } };
  const designBoard = {
    ...ordinary,
    boardId: "$design1",
    stateKey: "$design1",
    content: { ...ordinary.content, kind: "design" as const },
  };

  const bindingsFor = (opts: { board?: boolean; design?: boolean }) => {
    const { layer } = layerWith([jamBoard, designBoard]);
    return createMatrixBoardBindings({
      layer,
      userId: "@fac:example.org",
      uploadMedia: () => Promise.reject(new Error("no uploads expected")),
      ...(opts.board === false ? {} : { boardServiceUserId: "@jam-sync:example.org" }),
      ...(opts.design === false ? {} : { designServiceUserId: "@design-sync:example.org" }),
    });
  };

  it("hides jam boards when the board tier is off", async () => {
    const listed = await bindingsFor({ board: false }).catalog.list(ROOM, {
      includeArchived: true,
    });
    expect(listed.map((b) => b.boardId)).toEqual([designBoard.boardId]);
  });

  it("hides design boards when the design tier is off", async () => {
    const listed = await bindingsFor({ design: false }).catalog.list(ROOM, {
      includeArchived: true,
    });
    expect(listed.map((b) => b.boardId)).toEqual([jamBoard.boardId]);
  });

  it("lists both kinds when both tiers are on", async () => {
    const listed = await bindingsFor({}).catalog.list(ROOM, { includeArchived: true });
    expect(listed.map((b) => b.boardId).sort()).toEqual(
      [designBoard.boardId, jamBoard.boardId].sort(),
    );
  });
});

describe("the catalogue and purpose-tagged boards", () => {
  it("excludes them from listings — the Activities surface lists the SESSION instead", async () => {
    const { bindings } = bindingsWith([ordinary, sessionOwned]);
    const listed = await bindings.catalog.list(ROOM, { includeArchived: true });
    expect(listed.map((b) => b.boardId)).toEqual([ordinary.boardId]);
  });

  it("refuses tile actions against them — rename and archive resolve no entry", async () => {
    const { bindings, putCalls } = bindingsWith([ordinary, sessionOwned]);
    // The rule lives at the catalogue's one read path, so every action that
    // resolves an entry inherits it: a session-owned canvas cannot be renamed
    // or archived from a board tile, only through the session's own close.
    await expect(bindings.catalog.rename(sessionOwned.boardId, "sneaky")).rejects.toMatchObject({
      code: "NotFound",
    });
    await expect(bindings.catalog.archive(sessionOwned.boardId)).rejects.toMatchObject({
      code: "NotFound",
    });
    expect(putCalls).toEqual([]);

    // The ordinary sibling is untouched by the filter.
    await expect(bindings.catalog.rename(ordinary.boardId, "renamed")).resolves.toBeUndefined();
    expect(putCalls).toEqual([ordinary.boardId]);
  });
});

describe("the design service account", () => {
  const DESIGN = "@design-sync:example.org";

  /**
   * Only the two methods the design-service helper reaches. `inviteUser`
   * records the invite so a follow-up `getMembership` reports the account
   * present — the same transition a real homeserver makes, and what lets the
   * "first design board" gate resolve to a no-op on the second board.
   */
  const designBindings = (opts: { designServiceUserId?: string; membership?: string | null }) => {
    const invites: string[] = [];
    let membership = opts.membership ?? null;
    const layer = {
      getMembership: () => Promise.resolve(membership),
      inviteUser: (_room: string, userId: string) => {
        invites.push(userId);
        membership = "invite";
        return Promise.resolve();
      },
    } as unknown as MatrixDataLayer;
    const bindings = createMatrixBoardBindings({
      layer,
      userId: "@fac:example.org",
      uploadMedia: () => Promise.reject(new Error("no uploads expected")),
      ...(opts.designServiceUserId === undefined
        ? {}
        : { designServiceUserId: opts.designServiceUserId }),
    });
    return { bindings, invites };
  };

  it("is absent when no design tier is deployed", () => {
    // No id ⇒ no affordance dangling over a service that does not exist.
    const { bindings } = designBindings({});
    expect(bindings.designService).toBeUndefined();
  });

  it("exposes the configured id and invites through the layer", async () => {
    const { bindings, invites } = designBindings({ designServiceUserId: DESIGN });
    expect(bindings.designService?.userId).toBe(DESIGN);
    await bindings.designService?.invite(ROOM);
    expect(invites).toEqual([DESIGN]);
  });

  it("treats a joined or invited account as already present", async () => {
    const joined = designBindings({ designServiceUserId: DESIGN, membership: "join" });
    expect(await joined.bindings.designService?.isMember(ROOM)).toBe(true);
    const invited = designBindings({ designServiceUserId: DESIGN, membership: "invite" });
    expect(await invited.bindings.designService?.isMember(ROOM)).toBe(true);
  });

  it("treats an absent, departed or banned account as not present", async () => {
    // Same rule as boardService: only "no membership at all" is present, and a
    // removed account (leave/ban) reads absent so the invite is offered again.
    for (const membership of [null, "leave", "ban"]) {
      const { bindings } = designBindings({ designServiceUserId: DESIGN, membership });
      expect(await bindings.designService?.isMember(ROOM)).toBe(false);
    }
  });
});
