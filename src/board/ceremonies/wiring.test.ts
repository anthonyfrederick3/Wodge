import { RETRO_DEFINITION } from "@board-kit/ceremonies";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createFakeHomeserver } from "./matrix-ceremony-harness";
import { createCeremonyBindings } from "./wiring";

const FAC = "@fac:example.org";
const ROOM = "!board:example.org";

const context = {
  author: FAC,
  capabilities: new Set(["view", "comment", "edit"] as const),
  canManage: true,
};

/** Never reached in these tests — the store never touches the document. */
const layerStub: Pick<MatrixDataLayer, "boardSyncTicket" | "boardSyncUrl"> = {
  boardSyncTicket: () => Promise.reject(new Error("no document traffic expected")),
  boardSyncUrl: () => Promise.resolve(null),
};

const provisioned = () => {
  const server = createFakeHomeserver(ROOM);
  server.members = [FAC];
  server.powerLevels.users[FAC] = 50;
  return server;
};

describe("createCeremonyBindings", () => {
  it("launches sessions from the canonical retro template", () => {
    const bindings = createCeremonyBindings({
      client: provisioned().clientFor(FAC),
      layer: layerStub,
    });
    expect(bindings.definition).toBe(RETRO_DEFINITION);
  });

  it("resolves the room from the composite board id and scopes the session to its board", async () => {
    const bindings = createCeremonyBindings({
      client: provisioned().clientFor(FAC),
      layer: layerStub,
    });

    // The shell's id is `${roomId}|${suffix}`; Matrix keeps the records in
    // the room, and the store resolves that itself. Unresolved, getRoom would
    // answer null and every call would refuse with NotFound.
    const state = await bindings.store.startSession(`${ROOM}|abc`, RETRO_DEFINITION, context);
    expect(state.currentPhaseId).toBe("reflect");
    expect(state.participants).toContain(FAC);

    // The session answers ONLY to the board that started it. Board B reading
    // board A's retro as its own is how a reveal lands on the wrong document.
    expect(await bindings.store.getState(`${ROOM}|abc`, context)).not.toBeNull();
    expect(await bindings.store.getState(`${ROOM}|other`, context)).toBeNull();
  });

  it("refuses a second retro anywhere in the room while one runs", async () => {
    const bindings = createCeremonyBindings({
      client: provisioned().clientFor(FAC),
      layer: layerStub,
    });
    await bindings.store.startSession(`${ROOM}|abc`, RETRO_DEFINITION, context);
    // The room holds ONE session slot; overwriting another board's running
    // retro would discard drafts nobody has revealed yet.
    await expect(
      bindings.store.startSession(`${ROOM}|other`, RETRO_DEFINITION, context),
    ).rejects.toMatchObject({ code: "SessionActive" });
  });

  it("keeps one board's drafts unreachable through another board's id", async () => {
    const server = provisioned();
    const bindings = createCeremonyBindings({ client: server.clientFor(FAC), layer: layerStub });
    const boardId = `${ROOM}|abc`;

    await bindings.store.startSession(boardId, RETRO_DEFINITION, context);
    await bindings.store.putDraft(
      boardId,
      { draftId: "d1", text: "ship it", bucket: "went-well", anonymous: true },
      context,
    );
    const own = await bindings.store.listOwnDrafts(boardId, context);
    expect(own.map((d) => d.text)).toEqual(["ship it"]);

    // The other board has NO session, so there is nothing to list drafts
    // against — a reveal observed from that board cannot pull these in.
    await expect(bindings.store.listOwnDrafts(`${ROOM}|other`, context)).rejects.toMatchObject({
      code: "NotFound",
    });
  });
});

// No ops case here on purpose: the wiring's ops share `createChatJamConnect`
// with the engine by construction (one exported builder, two callers), and
// exercising a live document means a WebSocket — engine-jam's test territory.
