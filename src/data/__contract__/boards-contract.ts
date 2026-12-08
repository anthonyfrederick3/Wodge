import { describe, it, expect, vi, afterEach } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { BoardEventContentDTO } from "@chat/contracts/dtos/rooms";
import { at } from "../../test-utils/at";

const ROOM = "!r:agency.gov";

/**
 * Harness for the board-state contract.
 *
 * `seedRoom` plants a room the current user can administer — writing board
 * state and changing power levels both require it, and a layer that cannot be
 * given one would only ever exercise the refusal paths.
 */
export interface BoardsHarness {
  layer: MatrixDataLayer;
  seedRoom: (roomId: string) => void;
  /**
   * A room the caller may NOT reconfigure: `state_default` raised above their
   * level, or the board entry already set beyond it. Both are cases a single
   * "can I send m.room.power_levels?" check answers wrongly.
   */
  seedUnreconfigurableRoom: (roomId: string) => void;
  /**
   * A room that raised `state_default` above the caller's level, with NO
   * explicit `m.room.power_levels` entry — so the fallback chain is what
   * decides. A different rule from `seedUnreconfigurableRoom`, which pins the
   * current-value check instead.
   */
  seedRaisedStateDefaultRoom: (roomId: string) => void;
  /**
   * A room an OLDER release provisioned: both board event types at level 0,
   * no ceremony entries. The migration case — `boardsEnabled` must read it
   * as needing setup again, because the enable action is the only actor with
   * the authority to add the missing ceremony overrides.
   */
  seedPreCeremonyProvisionedRoom: (roomId: string) => void;
  /**
   * Writes content the public API would refuse, simulating another client
   * putting a malformed event into room state. Without this the parsing rules
   * could only be tested through a path that already validates.
   */
  writeRawBoardEvent: (roomId: string, boardId: string, content: unknown) => void;
  /**
   * Record a membership event for a user in a seeded room, with the exact
   * string the room state would carry. How a layer stores it is its business;
   * that `getMembership` reports this string back unchanged is the contract's.
   */
  seedMember: (roomId: string, userId: string, membership: string) => void;
  /**
   * What the board sync service answers for subsequent mints.
   *
   * A hook rather than a skip. Minting is where a board's identity, its room's
   * access control and the platform's error vocabulary meet, and the layers have
   * already been caught disagreeing about which failures a caller may retry — the
   * exact thing a shared case exists to prevent. How the answer is staged is
   * transport-specific; that the same answer produces the same error is not.
   */
  stageSyncTicket: (outcome: SyncTicketOutcome) => void;
}

/**
 * The answers a mint can get, named rather than described per layer.
 *
 * `unavailable` covers the relay being down AND the relay being unable to reach
 * the homeserver — one is its 5xx, the other its own 503, and a caller retries
 * both.
 */
export type SyncTicketOutcome = "granted" | "refused" | "deleted" | "unavailable";

const content = (title: string): BoardEventContentDTO => ({
  kind: "jam",
  title,
  lifecycle: "active",
  createdBy: "@alice:agency.gov",
  createdAt: 0,
  updatedAt: 0,
});

/**
 * The board state surface, held identically across every adapter.
 *
 * Two cases carry most of the weight. The `room.updated` case is what makes
 * board lists refresh at all — an adapter that writes state silently leaves
 * every open client stale. And `enableBoards` merges into
 * `m.room.power_levels`, so clobbering the rest of that event would break
 * moderation for the whole room.
 */
export function describeBoardsContract(name: string, makeHarness: () => BoardsHarness): void {
  describe(`${name} — boards contract`, () => {
    it("returns no board events for a room with none", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      expect(await layer.listBoardEvents(ROOM)).toEqual([]);
    });

    it("round-trips a board state event", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.putBoardEvent(ROOM, "board-1", content("Kickoff"));
      const event = at(await layer.listBoardEvents(ROOM));
      expect(event).toMatchObject({ boardId: "board-1", content: { title: "Kickoff" } });
    });

    it("replaces an entry written under the same board id", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.putBoardEvent(ROOM, "board-1", content("Kickoff"));
      await layer.putBoardEvent(ROOM, "board-1", content("Renamed"));
      const events = await layer.listBoardEvents(ROOM);
      // Keyed by board id, so a rename is an update rather than a duplicate.
      expect(events).toHaveLength(1);
      expect(events[0]?.content.title).toBe("Renamed");
    });

    it("keeps two boards in the same room distinct", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.putBoardEvent(ROOM, "board-1", content("One"));
      await layer.putBoardEvent(ROOM, "board-2", content("Two"));
      const titles = (await layer.listBoardEvents(ROOM)).map((e) => e.content.title).sort();
      expect(titles).toEqual(["One", "Two"]);
    });

    it("rejects a blank board id rather than writing an invisible entry", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      // Matrix accepts "" as a state key, so accepting a blank id produces a
      // SUCCESSFUL write that then vanishes from every listing — a silent data
      // loss that differs per platform.
      for (const blank of ["", "   "]) {
        await expect(layer.putBoardEvent(ROOM, blank, content("Ghost"))).rejects.toMatchObject({
          code: "InvalidInput",
        });
      }
      expect(await layer.listBoardEvents(ROOM)).toEqual([]);
    });

    it("ignores a malformed board event rather than surfacing it", async () => {
      const { layer, seedRoom, writeRawBoardEvent } = makeHarness();
      seedRoom(ROOM);
      await layer.putBoardEvent(ROOM, "good", content("Real"));
      // Any member may write this state event once the room opts in, so one
      // client must not be able to poison everyone else's catalogue with an
      // entry that satisfies the type but not the contract.
      for (const [id, bad] of Object.entries<unknown>({
        "bad-kind": { ...content("X"), kind: "bogus" },
        "bad-lifecycle": { ...content("X"), lifecycle: "whatever" },
        "missing-author": { ...content("X"), createdBy: undefined },
        "nan-timestamp": { ...content("X"), createdAt: Number.NaN },
        "not-an-object": "nope",
      })) {
        writeRawBoardEvent(ROOM, id, bad);
      }
      const listed = await layer.listBoardEvents(ROOM);
      expect(listed.map((e) => e.boardId)).toEqual(["good"]);
    });

    it("rejects malformed content at the WRITE boundary", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const bad: unknown[] = [
        { ...content("X"), kind: "bogus" },
        { ...content("X"), lifecycle: "whatever" },
        { ...content("X"), createdAt: 1.5 },
        { ...content("X"), createdAt: Number.NaN },
        { ...content("X"), createdBy: 42 },
        "not-an-object",
      ];
      for (const value of bad) {
        // Refused here, not silently written and then dropped on read — and
        // refused identically to Tauri's serde, which would reject the same
        // payloads during deserialization.
        await expect(
          layer.putBoardEvent(ROOM, "b", value as BoardEventContentDTO),
        ).rejects.toMatchObject({ code: "InvalidInput" });
      }
      expect(await layer.listBoardEvents(ROOM)).toEqual([]);
    });

    it("accepts a fractional timestamp on neither platform", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      // Timestamps are safe integers because the Rust DTO is i64. Accepting
      // 1.5 here would make the same event render on web and vanish on desktop.
      await expect(
        layer.putBoardEvent(ROOM, "b", { ...content("X"), updatedAt: 1.5 }),
      ).rejects.toMatchObject({ code: "InvalidInput" });
    });

    it("stores a copy, so mutating the written object changes nothing", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const written = { ...content("Kickoff") };
      await layer.putBoardEvent(ROOM, "board-1", written);
      // Storing the caller's object would let this rewrite state with no event
      // emitted, so every open client would silently disagree.
      (written as { title: string }).title = "Mutated";
      const listed = at(await layer.listBoardEvents(ROOM));
      expect(listed.content.title).toBe("Kickoff");
    });

    it("ignores a raw blank board id written by another client", async () => {
      const { layer, seedRoom, writeRawBoardEvent } = makeHarness();
      seedRoom(ROOM);
      await layer.putBoardEvent(ROOM, "good", content("Real"));
      // Rejecting blanks on write is not enough: Matrix accepts "" and "   "
      // as state keys, so another client can put one there directly.
      for (const blank of ["", "   ", "\t"]) {
        writeRawBoardEvent(ROOM, blank, content("Ghost"));
      }
      const listed = await layer.listBoardEvents(ROOM);
      expect(listed.map((e) => e.boardId)).toEqual(["good"]);
    });

    it("does not hand out a mutable reference to board content", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.putBoardEvent(ROOM, "board-1", content("Kickoff"));
      const first = at(await layer.listBoardEvents(ROOM));
      (first as { content: { title: string } }).content.title = "Mutated";
      const second = at(await layer.listBoardEvents(ROOM));
      expect(second.content.title).toBe("Kickoff");
    });

    it("ignores a legacy thumbnailUri on an entry rather than rejecting it", async () => {
      const { layer, seedRoom, writeRawBoardEvent } = makeHarness();
      seedRoom(ROOM);
      // Written by an older client, before thumbnails moved to their own event.
      writeRawBoardEvent(ROOM, "legacy", {
        ...content("Old board"),
        thumbnailUri: "mxc://stale",
      });
      const [entry] = await layer.listBoardEvents(ROOM);
      // Rejecting it would make those boards vanish; carrying it would give
      // two sources of truth for a thumbnail.
      expect(entry?.content.title).toBe("Old board");
      expect(entry?.content).not.toHaveProperty("thumbnailUri");
    });

    it("keeps a thumbnail in its own event, not on the catalogue entry", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.putBoardEvent(ROOM, "board-1", content("Kickoff"));
      await layer.putBoardThumbnail(ROOM, "board-1", { uri: "mxc://thumb", updatedAt: 1 });

      const [thumb] = await layer.listBoardThumbnails(ROOM);
      expect(thumb).toEqual({ boardId: "board-1", content: { uri: "mxc://thumb", updatedAt: 1 } });

      // Matrix replaces a state event wholesale and offers no compare-and-swap,
      // so recording a thumbnail on the catalogue entry would restore whatever
      // title and lifecycle were read — undoing a concurrent rename.
      const [entry] = await layer.listBoardEvents(ROOM);
      expect(entry?.content.title).toBe("Kickoff");
      expect(entry?.content).not.toHaveProperty("thumbnailUri");
    });

    it("does not let a thumbnail write undo a rename", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.putBoardEvent(ROOM, "board-1", content("Before"));
      await layer.putBoardEvent(ROOM, "board-1", content("Renamed"));
      await layer.putBoardThumbnail(ROOM, "board-1", { uri: "mxc://late", updatedAt: 2 });

      const [entry] = await layer.listBoardEvents(ROOM);
      expect(entry?.content.title).toBe("Renamed");
    });

    it('classifies a power-level change as changed: "permissions"', async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const seen: { changed?: string }[] = [];
      const off = layer.subscribe("room.updated", (e) => seen.push(e));
      await layer.enableBoards(ROOM, 0);
      off();
      // A consumer gating on capabilities must fail closed on exactly this and
      // must NOT re-read on ordinary activity — impossible if both arrive as
      // the same event.
      expect(seen.some((e) => e.changed === "permissions")).toBe(true);
    });

    it("provisions BOTH board event types, not just the catalogue entry", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.enableBoards(ROOM, 0);
      const after = await layer.getPowerLevels(ROOM);
      // A room provisioned for only the catalogue entry lets a member create a
      // board and then refuses their thumbnail with a 403.
      expect(after.events["us.teambespin.chat.board"]).toBe(0);
      expect(after.events["us.teambespin.chat.board.thumbnail"]).toBe(0);
    });

    it("provisions at the deployment's threshold, not users_default", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      // A read-mostly deployment: editing needs PL 50 even though ordinary
      // members sit at 0. Provisioning at users_default would let any member
      // write board state from another Matrix client, whatever this app's UI
      // decides.
      await layer.enableBoards(ROOM, 50);
      const after = await layer.getPowerLevels(ROOM);
      expect(after.events["us.teambespin.chat.board"]).toBe(50);
      expect(after.events["us.teambespin.chat.board.thumbnail"]).toBe(50);
      expect(await layer.boardsEnabled(ROOM, 50)).toBe(true);
      expect(await layer.boardsEnabled(ROOM, 0)).toBe(false);
    });

    it("reads a room provisioned before ceremonies as needing setup again", async () => {
      const { layer, seedPreCeremonyProvisionedRoom } = makeHarness();
      seedPreCeremonyProvisionedRoom(ROOM);
      // The room opted in under an older release: board types present,
      // ceremony overrides missing — its members can create boards but not
      // vote. "Enabled" answering true here would hide the enable action
      // forever, and nothing else has the authority to add the overrides.
      expect(await layer.boardsEnabled(ROOM, 0)).toBe(false);
      // Re-running the enable is the migration: the board entries are
      // rewritten idempotently and the ceremony entries arrive.
      await layer.enableBoards(ROOM, 0);
      expect(await layer.boardsEnabled(ROOM, 0)).toBe(true);
    });

    it("provisions the ceremony event types alongside the board ones", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.enableBoards(ROOM, 50);
      const after = await layer.getPowerLevels(ROOM);
      // Votes are state events every participant must be able to write, and
      // no later act has the authority to lower state_default for them — a
      // retro facilitator holds board-manage rights, not power over
      // m.room.power_levels. Without this entry, castVote refuses every
      // PL0 member of an otherwise fully provisioned room.
      expect(after.events["us.teambespin.chat.ceremony.vote"]).toBe(0);
      // Session control stays at the manager threshold, NOT the deployment's
      // edit level: facilitation acts on the session, not the document.
      expect(after.events["us.teambespin.chat.ceremony"]).toBe(50);
    });

    it("provisions the ceremony session record at the configured manager threshold", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      // A deployment that raised managerPowerLevel to 75. Provisioning at a
      // hardcoded 50 would let a PL50 member rewrite ceremony state from
      // another Matrix client — below the bar the UI's canManage enforces.
      await layer.enableBoards(ROOM, 0, 75);
      const after = await layer.getPowerLevels(ROOM);
      expect(after.events["us.teambespin.chat.ceremony"]).toBe(75);
      expect(after.events["us.teambespin.chat.ceremony.vote"]).toBe(0);
      // And "enabled" is judged against the SAME thresholds it provisions.
      expect(await layer.boardsEnabled(ROOM, 0, 75)).toBe(true);
      expect(await layer.boardsEnabled(ROOM, 0, 50)).toBe(false);
    });

    it("rejects a whitespace uri or an unsafe timestamp", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.putBoardEvent(ROOM, "board-1", content("Kickoff"));
      for (const bad of [
        { uri: "   ", updatedAt: 1 },
        { uri: "mxc://x", updatedAt: 1.5 },
        { uri: "mxc://x", updatedAt: Number.NaN },
        { uri: "mxc://x", updatedAt: 9_007_199_254_740_992 },
      ]) {
        // Adapters had drifted here: one trimmed and one did not, one required
        // a safe integer and one accepted any number — so the same event
        // rendered on web and vanished on desktop.
        await expect(layer.putBoardThumbnail(ROOM, "board-1", bad)).rejects.toMatchObject({
          code: "InvalidInput",
        });
      }
      expect(await layer.listBoardThumbnails(ROOM)).toEqual([]);
    });

    it("rejects a blank thumbnail uri or board id", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.putBoardEvent(ROOM, "board-1", content("Kickoff"));
      await expect(
        layer.putBoardThumbnail(ROOM, "board-1", { uri: "", updatedAt: 1 }),
      ).rejects.toMatchObject({ code: "InvalidInput" });
      await expect(
        layer.putBoardThumbnail(ROOM, "  ", { uri: "mxc://x", updatedAt: 1 }),
      ).rejects.toMatchObject({ code: "InvalidInput" });
      expect(await layer.listBoardThumbnails(ROOM)).toEqual([]);
    });

    it("reports boards disabled in a room that has not opted in", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      // Matrix defaults state events to PL 50, so an ordinary member cannot
      // write one until the room grants this event type explicitly.
      expect(await layer.boardsEnabled(ROOM, 0)).toBe(false);
    });

    it("rejects an unknown room rather than reporting it disabled", async () => {
      const { layer } = makeHarness();
      // "Unknown room" and "not opted in" are different answers. Collapsing
      // them would render an enable button for a room that does not exist.
      await expect(layer.boardsEnabled("!nonexistent:agency.gov", 0)).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("reports whether this user could enable boards", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      // The harness seeds an admin, so this is true; the point is that the
      // question is answered adapter-side at all. The level required to rewrite
      // m.room.power_levels falls back to state_default, which PowerLevelsDTO
      // omits — a caller computing it from the exposed fields gets it wrong in
      // exactly the rooms that customise it.
      expect(await layer.canEnableBoards(ROOM, 0)).toBe(true);
    });

    it("reports canEnableBoards false when the rewrite itself would be rejected", async () => {
      const { layer, seedUnreconfigurableRoom } = makeHarness();
      seedUnreconfigurableRoom(ROOM);
      // Matrix checks BOTH that the sender may send m.room.power_levels AND
      // that the current and new values of the entry being changed are within
      // their level. A caller who passes the first and fails the second would
      // be offered an "Enable boards" button the homeserver then rejects.
      expect(await layer.canEnableBoards(ROOM, 0)).toBe(false);
    });

    it("honours a raised state_default when no explicit override exists", async () => {
      const { layer, seedRaisedStateDefaultRoom } = makeHarness();
      seedRaisedStateDefaultRoom(ROOM);
      // state_default is 100 and nothing overrides m.room.power_levels, so a
      // PL50 caller cannot send it at all. An adapter assuming 50 here — the
      // spec default rather than the ROOM's — reports true and offers a button
      // the homeserver rejects.
      expect(await layer.canEnableBoards(ROOM, 0)).toBe(false);
    });

    it("rejects canEnableBoards for an unknown room", async () => {
      const { layer } = makeHarness();
      await expect(layer.canEnableBoards("!nonexistent:agency.gov", 0)).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("reports boards enabled after enableBoards", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      await layer.enableBoards(ROOM, 0);
      expect(await layer.boardsEnabled(ROOM, 0)).toBe(true);
    });

    it("returns a sent comment, with the sender and an id the server assigned", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);

      const eventId = await layer.sendBoardComment(ROOM, {
        boardId: "board-1",
        nodeId: "n1",
        body: "does this need a back button?",
      });

      const listed = (await layer.listBoardComments(ROOM)).comments;
      const sent = listed.find((event) => event.eventId === eventId);
      expect(sent?.content).toMatchObject({
        boardId: "board-1",
        nodeId: "n1",
        body: "does this need a back button?",
      });
      // The id must come from the server: it is what threads a reply and what a
      // resolution points at.
      expect(eventId).not.toBe("");
      expect(sent?.sender).not.toBe("");
    });

    it("carries an optional anchor point", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const eventId = await layer.sendBoardComment(ROOM, {
        boardId: "board-1",
        nodeId: "n1",
        body: "here specifically",
        point: { x: 12, y: 34 },
      });

      const listed = (await layer.listBoardComments(ROOM)).comments;
      expect(listed.find((e) => e.eventId === eventId)?.content.point).toEqual({ x: 12, y: 34 });
    });

    it("does not hand out a mutable reference to a comment's anchor", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const eventId = await layer.sendBoardComment(ROOM, {
        boardId: "board-1",
        nodeId: "n1",
        body: "here specifically",
        point: { x: 12, y: 34 },
      });

      const first = (await layer.listBoardComments(ROOM)).comments;
      const point = first.find((e) => e.eventId === eventId)?.content.point;
      if (point === undefined) throw new Error("the comment came back without its anchor");
      // `readonly` is a compile-time promise; a plain JavaScript caller is not
      // bound by it. Moving someone's pin by writing to a listing is not a
      // thing any adapter may allow — least of all only one of them.
      (point as { x: number }).x = 999;

      const second = (await layer.listBoardComments(ROOM)).comments;
      expect(second.find((e) => e.eventId === eventId)?.content.point).toEqual({ x: 12, y: 34 });
    });

    it("refuses a comment with no body", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      // Every adapter rejects the same values, so one client cannot write what
      // another then refuses to read.
      await expect(
        layer.sendBoardComment(ROOM, { boardId: "board-1", nodeId: "n1", body: "   " }),
      ).rejects.toMatchObject({ code: "InvalidInput" });
      expect((await layer.listBoardComments(ROOM)).comments).toEqual([]);
    });

    it("signals the room when a comment is sent", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const seen: { changed?: string }[] = [];
      const off = layer.subscribe("room.updated", (e) => seen.push(e));

      await layer.sendBoardComment(ROOM, { boardId: "board-1", nodeId: "n1", body: "hello" });

      await vi.waitFor(() => {
        expect(seen.length).toBeGreaterThan(0);
      });
      // Its OWN kind. "activity" hides it from the comment store, which is the
      // only consumer that wants it; structural makes every comment re-derive
      // the room's whole state surface.
      expect(seen[0]?.changed).toBe("comments");
      off();
    });

    it("emits a structural room.updated when a board event is written", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const seen: { changed?: string }[] = [];
      const off = layer.subscribe("room.updated", (e) => seen.push(e));
      await layer.putBoardEvent(ROOM, "board-1", content("Kickoff"));
      await vi.waitFor(() => {
        expect(seen.length).toBeGreaterThan(0);
      });
      // Structural, not "activity" — the router invalidates broadly on this,
      // which is what refreshes an open board list.
      expect(seen[0]?.changed).toBeUndefined();
      off();
    });

    it("preserves unrelated power-level settings when enabling", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      // Snapshotted by value. A layer that returns its live record would
      // otherwise alias `before` to `after`, and this comparison could never
      // fail however badly enableBoards behaved.
      const before = structuredClone(await layer.getPowerLevels(ROOM));
      await layer.enableBoards(ROOM, 0);
      const after = await layer.getPowerLevels(ROOM);
      // enableBoards merges into m.room.power_levels. Rebuilding that event
      // from scratch would drop `users` and `redact`, breaking moderation for
      // the whole room.
      expect(after.users).toEqual(before.users);
      expect(after.redact).toBe(before.redact);
    });

    it("does not hand out a mutable reference to its power-level state", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const first = await layer.getPowerLevels(ROOM);
      first.events.injected = 1;
      // A layer returning its live record lets any caller rewrite the room's
      // moderation model by accident — and makes before/after comparisons in
      // this very suite alias one object, so they can never fail.
      const second = await layer.getPowerLevels(ROOM);
      expect(second.events.injected).toBeUndefined();
    });

    it("leaves other event levels intact when enabling", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const before = structuredClone(await layer.getPowerLevels(ROOM));
      await layer.enableBoards(ROOM, 0);
      const after = await layer.getPowerLevels(ROOM);
      for (const [type, level] of Object.entries(before.events)) {
        expect(after.events[type]).toBe(level);
      }
    });
    describe("getMembership", () => {
      const SERVICE = "@boards-svc:agency.gov";

      it("reports the membership the room records — the string passes through", async () => {
        const { layer, seedRoom, seedMember } = makeHarness();
        seedRoom(ROOM);
        seedMember(ROOM, SERVICE, "join");
        seedMember(ROOM, "@banned:agency.gov", "ban");
        // Both directions of the gate: "join" is what hides the re-provision
        // action, and a BANNED service account must read back as banned — a
        // layer normalising every present member to "join" would offer nothing
        // to fix in exactly the room that needs an admin.
        expect(await layer.getMembership(ROOM, SERVICE)).toBe("join");
        expect(await layer.getMembership(ROOM, "@banned:agency.gov")).toBe("ban");
      });

      it("answers null for a user the room records no membership for", async () => {
        const { layer, seedRoom } = makeHarness();
        seedRoom(ROOM);
        // null is the "offer re-provisioning" answer, so it must mean exactly
        // "no membership event" and nothing else.
        expect(await layer.getMembership(ROOM, "@ghost:agency.gov")).toBeNull();
      });

      it("rejects an unknown room rather than answering null", async () => {
        const { layer } = makeHarness();
        // Same rule as boardsEnabled: "unknown room" and "no membership" must
        // not collapse into one null, or the UI offers to re-provision a room
        // that does not exist.
        await expect(layer.getMembership("!nonexistent:agency.gov", SERVICE)).rejects.toMatchObject(
          { code: "NotFound" },
        );
      });
    });

    describe("boardSyncTicket", () => {
      const BOARD = `${ROOM}|abc`;

      // A layer that stages its answer by stubbing a global has to put it back,
      // or the stub outlives this block and answers for cases that never asked.
      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it("mints a ticket for a board in a room the user is in", async () => {
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("granted");
        const ticket = await layer.boardSyncTicket(BOARD);
        // Opaque: nothing in the app parses it, so the only portable claim is
        // that there IS one.
        expect(typeof ticket).toBe("string");
        expect(ticket.length).toBeGreaterThan(0);
      });

      it("binds the ticket to the room the board id names", async () => {
        // The scope half of a board id selects the room whose access control
        // applies. A board in a room the user is not in cannot be minted for,
        // and that is the binding — not anything the request happens to carry.
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("granted");
        await expect(layer.boardSyncTicket("!elsewhere:agency.gov|abc")).rejects.toMatchObject({
          code: "NotFound",
        });
      });

      it("refuses an id that is not a board id", async () => {
        // Guessing a boundary would be guessing which room governs the board.
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("granted");
        for (const bad of ["no-separator", "|abc", `${ROOM}|`, `${ROOM}|a|b`, ""]) {
          await expect(layer.boardSyncTicket(bad)).rejects.toMatchObject({
            code: "InvalidInput",
          });
        }
      });

      it("refuses a malformed id before anything the relay could say", async () => {
        // Precedence, not just classification. A layer that consulted the service —
        // or its own configuration — first would answer NetworkError for an input it
        // can reject on sight, and the three layers would then disagree about which
        // error a bad id produces depending on what else happened to be wrong.
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("unavailable");
        await expect(layer.boardSyncTicket("not-a-board-id")).rejects.toMatchObject({
          code: "InvalidInput",
        });
      });

      it("reports a refusal as a terminal permission error", async () => {
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("refused");
        await expect(layer.boardSyncTicket(BOARD)).rejects.toMatchObject({
          code: "Forbidden",
          recoverable: false,
        });
      });

      it("reports a deleted board as terminal", async () => {
        // A caller acts on a recoverable error by asking again, so a deletion
        // classified as an outage retries forever and reads as a service fault.
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("deleted");
        await expect(layer.boardSyncTicket(BOARD)).rejects.toMatchObject({
          code: "NotFound",
          recoverable: false,
        });
      });

      it("reports an unavailable service as retryable", async () => {
        // The case the layers actually diverged on: native marked every relay
        // failure terminal while web retried the identical one, and a caller
        // cannot branch on which platform it is running on.
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("unavailable");
        await expect(layer.boardSyncTicket(BOARD)).rejects.toMatchObject({
          code: "NetworkError",
          recoverable: true,
        });
      });
    });

    describe("designTicket", () => {
      // The design mint is staged the same way as the sync mint (the granted body
      // carries the design fields too), so a caller cannot tell the two apart by
      // how they fail — the property that let us swap one for the other by kind.
      const BOARD = `${ROOM}|abc`;

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it("mints a ticket AND the server-derived target for a board in the user's room", async () => {
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("granted");
        const minted = await layer.designTicket(BOARD);
        expect(typeof minted.ticket).toBe("string");
        expect(minted.ticket.length).toBeGreaterThan(0);
        expect(typeof minted.expiresAt).toBe("number");
        // The target is the whole point: the client cannot open a board without
        // the file, page, and team the server resolved.
        expect(typeof minted.target.fileId).toBe("string");
        expect(typeof minted.target.pageId).toBe("string");
        expect(typeof minted.target.teamId).toBe("string");
      });

      it("binds the ticket to the room the board id names", async () => {
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("granted");
        await expect(layer.designTicket("!elsewhere:agency.gov|abc")).rejects.toMatchObject({
          code: "NotFound",
        });
      });

      it("refuses an id that is not a board id, before consulting the service", async () => {
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("unavailable");
        for (const bad of ["no-separator", "|abc", `${ROOM}|`, `${ROOM}|a|b`, ""]) {
          await expect(layer.designTicket(bad)).rejects.toMatchObject({ code: "InvalidInput" });
        }
      });

      it("reports a refusal as a terminal permission error", async () => {
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("refused");
        await expect(layer.designTicket(BOARD)).rejects.toMatchObject({
          code: "Forbidden",
          recoverable: false,
        });
      });

      it("reports an unavailable service as retryable", async () => {
        const { layer, seedRoom, stageSyncTicket } = makeHarness();
        seedRoom(ROOM);
        stageSyncTicket("unavailable");
        await expect(layer.designTicket(BOARD)).rejects.toMatchObject({
          code: "NetworkError",
          recoverable: true,
        });
      });
    });
  });
}
