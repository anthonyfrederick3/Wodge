import { createHash } from "node:crypto";
import type { BoardApplyContext, BoardOp, CapabilitySet } from "@board-kit/contracts";
import type { JamDocument, JamElement } from "./document.ts";
import { createJamDocumentOps } from "./document-ops.ts";
import { createMemoryBoard } from "./test-doubles.ts";

/**
 * The properties that make the write surface trustworthy, each pinned against
 * the shared-scene double — which models exactly what the relay provides: one
 * durable scene many connections read and write.
 */

const sha256 = (input: string): string => createHash("sha256").update(input).digest("hex");

const caps = (...list: ("view" | "comment" | "edit")[]): CapabilitySet => new Set(list);

const applyCtx = (key: string, capabilities = caps("view", "edit")): BoardApplyContext => ({
  author: "@alice:agency.gov",
  capabilities,
  idempotencyKey: key,
});

const sticky = (text: string, x = 0, y = 0): BoardOp => ({ op: "add-sticky", text, at: { x, y } });

const opsOver = (board = createMemoryBoard([])) => ({
  board,
  ops: createJamDocumentOps({ connect: board.connect, hash: sha256 }),
});

describe("reading through the ops surface", () => {
  it("refuses without view", async () => {
    const { ops } = opsOver();
    await expect(ops.read("b1", { author: "@a:x", capabilities: caps("edit") })).rejects.toThrow(
      /view/,
    );
  });

  it("projects the same index the engine serves", async () => {
    const { ops } = opsOver();
    await ops.apply("b1", [sticky("hello", 40, 60)], applyCtx("k1"));
    const snapshot = await ops.read("b1", { author: "@a:x", capabilities: caps("view") });
    expect(snapshot.nodes).toHaveLength(1);
    expect(snapshot.nodes[0]).toMatchObject({
      kind: "sticky",
      text: "hello",
      bbox: { x: 40, y: 60 },
    });
    // No revision: the jam document merges per element.
    expect(snapshot.revision).toBeUndefined();
  });
});

describe("applying stickies", () => {
  it("creates one node per op, positionally", async () => {
    const { ops } = opsOver();
    const result = await ops.apply("b1", [sticky("one"), sticky("two", 260)], applyCtx("k1"));
    expect(result.replayed).toBe(false);
    expect(result.results).toHaveLength(2);
    const [a, b] = result.results;
    expect(a?.createdNodeIds).toHaveLength(1);
    expect(b?.createdNodeIds).toHaveLength(1);
    expect(a?.createdNodeIds[0]).not.toBe(b?.createdNodeIds[0]);
  });

  it("refuses without edit, before anything else", async () => {
    const { ops } = opsOver();
    await expect(ops.apply("b1", [sticky("x")], applyCtx("k1", caps("view")))).rejects.toThrow(
      /edit/,
    );
  });

  it("refuses non-finite coordinates, applying nothing", async () => {
    // JSON transport turns NaN/Infinity into null — a node every reader
    // would silently drop, created by an apparently successful apply.
    const { ops } = opsOver();
    await expect(
      ops.apply("b1", [sticky("ok"), sticky("bad", Number.NaN)], applyCtx("k1")),
    ).rejects.toThrow(/not placeable/);
    const snapshot = await ops.read("b1", { author: "@a:x", capabilities: caps("view") });
    expect(snapshot.nodes).toHaveLength(0);
  });

  it("refuses a batch containing an unsupported op, applying nothing", async () => {
    const { ops } = opsOver();
    const batch: BoardOp[] = [sticky("fine"), { op: "delete", node: { nodeId: "n1" } }];
    await expect(ops.apply("b1", batch, applyCtx("k1"))).rejects.toThrow(/unsupported/);
    const snapshot = await ops.read("b1", { author: "@a:x", capabilities: caps("view") });
    expect(snapshot.nodes).toHaveLength(0);
  });

  it("refuses when the DOCUMENT's authority does not grant edit", async () => {
    // The caller's own set has edit; the document's grader says no. Same
    // gate the mounted canvas honors, and checked before replay detection.
    const doc: JamDocument = {
      elements: () => [],
      commit: () => Promise.resolve(),
      onElements: () => () => undefined,
      participants: () => [],
      onParticipants: () => () => undefined,
      onCapabilities: (listener) => {
        // A ready-bearing document REPLAYS its held grant to late subscribers.
        listener(caps("view"));
        return () => undefined;
      },
      snapshot: () => Promise.resolve("s1"),
      close: () => undefined,
    };
    const ops = createJamDocumentOps({ connect: () => doc, hash: sha256 });
    await expect(ops.apply("b1", [sticky("x")], applyCtx("k1"))).rejects.toThrow(/authority/);
  });
});

describe("idempotency lives in the document, not this process", () => {
  it("replays the same key without applying again", async () => {
    const { ops } = opsOver();
    const first = await ops.apply("b1", [sticky("once")], applyCtx("k1"));
    const second = await ops.apply("b1", [sticky("once")], applyCtx("k1"));
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.results).toEqual(first.results);
    const snapshot = await ops.read("b1", { author: "@a:x", capabilities: caps("view") });
    expect(snapshot.nodes).toHaveLength(1);
  });

  it("replays for a DIFFERENT client holding the same key", async () => {
    // The retry arrives on a fresh ops instance over the same board — a
    // reloaded tab, or another device finishing what this one started.
    // Nothing in process memory can answer that; the document does.
    const board = createMemoryBoard([]);
    const first = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    const second = createJamDocumentOps({ connect: board.connect, hash: sha256 });

    const original = await first.apply("b1", [sticky("shared")], applyCtx("k1"));
    const retried = await second.apply("b1", [sticky("shared")], applyCtx("k1"));

    expect(retried.replayed).toBe(true);
    expect(retried.results).toEqual(original.results);
    const snapshot = await first.read("b1", { author: "@a:x", capabilities: caps("view") });
    expect(snapshot.nodes).toHaveLength(1);
  });

  it("never resurrects a sticky the user deleted — the tombstone answers", async () => {
    const board = createMemoryBoard([]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    const first = await ops.apply("b1", [sticky("deleted later")], applyCtx("k1"));
    const nodeId = first.results[0]?.createdNodeIds[0];

    // The user deletes the revealed sticky: Excalidraw flags, never removes.
    const doc = board.connect("b1");
    const flagged = doc
      .elements()
      .map((e): JamElement => (e.id === nodeId ? { ...e, isDeleted: true } : e));
    await doc.commit(flagged);
    doc.close();

    const retried = await ops.apply("b1", [sticky("deleted later")], applyCtx("k1"));
    expect(retried.replayed).toBe(true);
    // Still deleted: the index excludes tombstones, and the retry added nothing.
    const snapshot = await ops.read("b1", { author: "@a:x", capabilities: caps("view") });
    expect(snapshot.nodes.map((n) => n.nodeId)).not.toContain(nodeId);
  });

  it("completes a torn batch instead of duplicating its survivors", async () => {
    const board = createMemoryBoard([]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    await ops.apply("b1", [sticky("kept"), sticky("lost")], applyCtx("k1"));

    // Simulate a torn write: the second sticky's pair vanishes entirely.
    const doc = board.connect("b1");
    const all = doc.elements();
    const lostContainer = all.find((e) => e.type === "rectangle" && e.id.endsWith("-1"));
    await doc.commit(
      all.filter((e) => e.id !== lostContainer?.id && e.containerId !== lostContainer?.id),
    );
    doc.close();

    const repaired = await ops.apply("b1", [sticky("kept"), sticky("lost")], applyCtx("k1"));
    // This retry did work, and says so.
    expect(repaired.replayed).toBe(false);
    const snapshot = await ops.read("b1", { author: "@a:x", capabilities: caps("view") });
    expect(snapshot.nodes.map((n) => n.text).sort()).toEqual(["kept", "lost"]);
  });

  it("refuses a key reused with a different batch size", async () => {
    // A longer batch would write its tail as "missing"; a shorter one would
    // return truncated results as a replay. Both are the caller's key bug,
    // and both are refused by the size the batch elements recorded.
    const { ops } = opsOver();
    await ops.apply("b1", [sticky("one")], applyCtx("k1"));
    await expect(ops.apply("b1", [sticky("one"), sticky("two")], applyCtx("k1"))).rejects.toThrow(
      /reused with a different batch/,
    );

    const board2 = opsOver();
    await board2.ops.apply("b1", [sticky("one"), sticky("two")], applyCtx("k1"));
    await expect(board2.ops.apply("b1", [sticky("one")], applyCtx("k1"))).rejects.toThrow(
      /reused with a different batch/,
    );
    // The honest retry still replays.
    const replay = await board2.ops.apply("b1", [sticky("one"), sticky("two")], applyCtx("k1"));
    expect(replay.replayed).toBe(true);
  });

  it("refuses a key reused with a SAME-SIZED batch whose content drifted", async () => {
    // Size alone missed this: a 'replay' would return node ids for content
    // the board does not hold. The recorded canonical hash catches text,
    // position, and color drift alike.
    const { ops } = opsOver();
    await ops.apply("b1", [sticky("original", 10, 20)], applyCtx("k1"));

    await expect(ops.apply("b1", [sticky("edited", 10, 20)], applyCtx("k1"))).rejects.toThrow(
      /reused with a different batch/,
    );
    await expect(ops.apply("b1", [sticky("original", 99, 20)], applyCtx("k1"))).rejects.toThrow(
      /reused with a different batch/,
    );

    // The byte-faithful retry is still a replay.
    const replay = await ops.apply("b1", [sticky("original", 10, 20)], applyCtx("k1"));
    expect(replay.replayed).toBe(true);
  });

  it("keys by board: the same idempotency key on another board applies fresh", async () => {
    const { ops } = opsOver();
    await ops.apply("b1", [sticky("here")], applyCtx("k1"));
    const other = await ops.apply("b2", [sticky("there")], applyCtx("k1"));
    expect(other.replayed).toBe(false);
  });
});

describe("stacking", () => {
  it("an empty batch is always fresh, and applies nothing", async () => {
    const { ops } = opsOver();
    const result = await ops.apply("b1", [], applyCtx("k1"));
    expect(result).toEqual({ results: [], replayed: false });
    // And again: still fresh — there is no record it could be a replay of.
    const again = await ops.apply("b1", [], applyCtx("k1"));
    expect(again.replayed).toBe(false);
  });

  it("carries PLACED fractional indices, ascending, after the scene's max", async () => {
    // Unplaced elements stack in whatever order each client saw them — the
    // divergence fractional indices exist to prevent. Ours are placed,
    // deterministic, and greater than everything already on the board.
    const board = createMemoryBoard([
      { id: "old", type: "rectangle", x: 0, y: 0, width: 10, height: 10, index: "a5" },
    ]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    await ops.apply("b1", [sticky("one"), sticky("two")], applyCtx("k1"));

    const doc = board.connect("b1");
    const indices = doc
      .elements()
      .filter((e) => e.id !== "old")
      .map((e) => e.index);
    doc.close();
    expect(indices.every((i) => typeof i === "string" && i > "a5")).toBe(true);
    const sorted = [...(indices as string[])].sort();
    expect(indices).toEqual(sorted);
    // And deterministic: a second client generating over the same scene
    // would mint identical bytes — pinned via the digest-stable id scheme
    // elsewhere; here the shape of the keys is what matters.
    expect(new Set(indices).size).toBe(indices.length);
  });
});

describe("what an apply leaves behind", () => {
  it("two DIFFERENT batches from one horizon mint distinct indices", async () => {
    // Same scene, different keys: identical indices across distinct elements
    // would read as invalid to the canvas and be rewritten — churn.
    const board = createMemoryBoard([]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    const a = await ops.apply("b1", [sticky("first")], applyCtx("batch-a"));
    // The second batch reads the scene AFTER the first landed, but even if
    // both had raced from the empty horizon, their fractions differ.
    const b = await ops.apply("b1", [sticky("second")], applyCtx("batch-b"));

    const doc = board.connect("b1");
    const indices = doc.elements().map((e) => e.index);
    doc.close();
    expect(new Set(indices).size).toBe(indices.length);
    expect(a.results[0]?.createdNodeIds[0]).not.toBe(b.results[0]?.createdNodeIds[0]);
  });

  it("a trailing-zero fraction is malformed and gets repaired", async () => {
    // "a10" ends its fraction in the smallest digit, which the format
    // forbids. It counts as unplaced and is reindexed to a real key.
    const board = createMemoryBoard([
      {
        id: "tz",
        type: "rectangle",
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        index: "a10",
        versionNonce: 9,
      },
    ]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    await ops.apply("b1", [sticky("fine")], applyCtx("k1"));
    const doc = board.connect("b1");
    const repaired = doc.elements().find((e) => e.id === "tz")?.index;
    doc.close();
    expect(repaired).not.toBe("a10");
    expect(typeof repaired === "string" && !repaired.endsWith("0")).toBe(true);
  });

  it("a NEGATIVE fractional index is valid, untouched, and stacked under", async () => {
    // "Zz" is the format's position-before-a0 — an element the user moved to
    // the back. Reading uppercase heads as malformed would 'repair' it and
    // silently change real z-order.
    const board = createMemoryBoard([
      {
        id: "back",
        type: "rectangle",
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        index: "Zz",
        versionNonce: 9,
      },
    ]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    const result = await ops.apply("b1", [sticky("front")], applyCtx("k1"));
    const containerId = result.results[0]?.createdNodeIds[0];

    const doc = board.connect("b1");
    const back = doc.elements().find((e) => e.id === "back");
    const front = doc.elements().find((e) => e.id === containerId);
    doc.close();
    expect(back?.index).toBe("Zz");
    expect(back?.versionNonce).toBe(9);
    const placed = front?.index;
    expect(typeof placed === "string" && placed > "Zz").toBe(true);
  });

  it("leaves a zero-nonce legacy element alone — nothing sits safely below it", async () => {
    const board = createMemoryBoard([
      { id: "l0", type: "rectangle", x: 0, y: 0, width: 10, height: 10 },
    ]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    await ops.apply("b1", [sticky("above")], applyCtx("k1"));
    const doc = board.connect("b1");
    const untouched = doc.elements().find((e) => e.id === "l0");
    doc.close();
    expect(untouched?.index).toBeUndefined();
    expect(untouched?.versionNonce).toBeUndefined();
  });

  it("treats a malformed index as unplaced, never as a horizon to build on", async () => {
    // "junk" is base62 but structurally invalid: its head demands an 11-char
    // integer part. A successor derived from it would be invalid too, and
    // the canvas's repair would rewrite our sticky's key.
    const board = createMemoryBoard([
      { id: "bad", type: "rectangle", x: 0, y: 0, width: 10, height: 10, index: "junk" },
    ]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    const result = await ops.apply("b1", [sticky("sound")], applyCtx("k1"));
    const containerId = result.results[0]?.createdNodeIds[0];

    const doc = board.connect("b1");
    const placed = doc.elements().find((e) => e.id === containerId)?.index;
    doc.close();
    // Derived from the clean keyspace — one skip reserved for the repaired
    // element — not from "junk". The batch fraction follows the integer.
    expect(placed?.startsWith("a2")).toBe(true);
  });

  it("indexes past legacy UNPLACED elements, where the canvas's repair lands them", async () => {
    // Three unindexed legacy elements will be repaired to the bottom keys of
    // the keyspace on the next canvas load; the sticky must clear them or it
    // ends up underneath after the repair.
    const board = createMemoryBoard([
      { id: "l1", type: "rectangle", x: 0, y: 0, width: 10, height: 10, versionNonce: 9 },
      { id: "l2", type: "rectangle", x: 0, y: 0, width: 10, height: 10, versionNonce: 9 },
      { id: "l3", type: "rectangle", x: 0, y: 0, width: 10, height: 10, versionNonce: 9 },
    ]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    const result = await ops.apply("b1", [sticky("on top")], applyCtx("k1"));
    const containerId = result.results[0]?.createdNodeIds[0];

    const doc = board.connect("b1");
    const container = doc.elements().find((e) => e.id === containerId);
    const legacy = doc
      .elements()
      .filter((e) => ["l1", "l2", "l3"].includes(e.id))
      .map((e) => e.index);
    doc.close();
    // The SAME commit reindexed the legacy elements below the sticky, so the
    // canvas has nothing left to repair — and no chance to key them above.
    expect(legacy.every((i) => typeof i === "string" && i !== "")).toBe(true);
    // At the same version with a one-lower nonce: beats the untouched
    // original, loses to any real edit (which bumps version).
    const reindexedCopy = board
      .connect("b1")
      .elements()
      .find((e) => e.id === "l1");
    expect(reindexedCopy?.version).toBeUndefined();
    expect(reindexedCopy?.versionNonce).toBe(8);
    const placed = container?.index;
    expect(
      typeof placed === "string" && legacy.every((i) => typeof i === "string" && i < placed),
    ).toBe(true);
  });

  it("adds to the scene it read — concurrent content survives", async () => {
    const board = createMemoryBoard([
      { id: "peer-1", type: "rectangle", x: 500, y: 500, width: 50, height: 50 },
    ]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    await ops.apply("b1", [sticky("mine")], applyCtx("k1"));
    const doc = board.connect("b1");
    expect(doc.elements().some((e) => e.id === "peer-1")).toBe(true);
    doc.close();
  });

  it("builds a real sticky: container plus bound text the index reads back", async () => {
    const board = createMemoryBoard([]);
    const ops = createJamDocumentOps({ connect: board.connect, hash: sha256 });
    const result = await ops.apply("b1", [sticky("note", 10, 20)], applyCtx("k1"));
    const containerId = result.results[0]?.createdNodeIds[0];

    const doc = board.connect("b1");
    const container = doc.elements().find((e) => e.id === containerId);
    const text = doc.elements().find((e) => e.containerId === containerId);
    doc.close();
    expect(container).toMatchObject({ type: "rectangle", x: 10, y: 20 });
    expect(text).toMatchObject({ type: "text", text: "note" });
  });
});
