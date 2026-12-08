import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rm, mkdtemp } from "node:fs/promises";
import {
  ArchiveWriter,
  GENESIS_HASH,
  hashLine,
  headHashOf,
  serializeRecord,
  verifyChain,
  type ArchiveRecord,
} from "./archive.js";

const rec = (over: Partial<ArchiveRecord> = {}): ArchiveRecord => ({
  ts: "2026-07-07T00:00:00.000Z",
  version: 1,
  roomId: "!r:x",
  eventId: "$e1",
  sender: "@a:x",
  type: "m.room.message",
  content: { body: "hi", msgtype: "m.text" },
  encrypted: true,
  prevHash: GENESIS_HASH,
  ...over,
});

describe("serializeRecord", () => {
  it("is stable regardless of input key order", () => {
    const a = serializeRecord(rec());
    const b = serializeRecord({
      prevHash: GENESIS_HASH,
      encrypted: true,
      content: { body: "hi", msgtype: "m.text" },
      type: "m.room.message",
      sender: "@a:x",
      eventId: "$e1",
      roomId: "!r:x",
      version: 1,
      ts: "2026-07-07T00:00:00.000Z",
    });
    expect(a).toBe(b);
  });
});

describe("verifyChain", () => {
  it("accepts an intact chain", () => {
    const l1 = serializeRecord(rec());
    const l2 = serializeRecord(rec({ eventId: "$e2", prevHash: hashLine(l1) }));
    expect(verifyChain([l1, l2])).toEqual({ ok: true });
  });

  it("ignores blank trailing lines", () => {
    const l1 = serializeRecord(rec());
    expect(verifyChain([l1, "", "  "])).toEqual({ ok: true });
  });

  it("catches an edit to an earlier record (its hash no longer matches next prevHash)", () => {
    const l1 = serializeRecord(rec());
    const l2 = serializeRecord(rec({ eventId: "$e2", prevHash: hashLine(l1) }));
    const tampered = serializeRecord(rec({ content: { body: "EDITED" } }));
    const check = verifyChain([tampered, l2]);
    expect(check.ok).toBe(false);
    expect(check.brokenAt).toBe(1);
  });

  it("catches a deleted record (chain skips a link)", () => {
    const l1 = serializeRecord(rec());
    const l2 = serializeRecord(rec({ eventId: "$e2", prevHash: hashLine(l1) }));
    const l3 = serializeRecord(rec({ eventId: "$e3", prevHash: hashLine(l2) }));
    // Drop l2 → l3.prevHash points at a hash that isn't the running head.
    expect(verifyChain([l1, l3]).ok).toBe(false);
  });
});

describe("headHashOf", () => {
  it("is genesis for an empty archive, else the last line's hash", () => {
    expect(headHashOf([])).toBe(GENESIS_HASH);
    const l1 = serializeRecord(rec());
    expect(headHashOf([l1, ""])).toBe(hashLine(l1));
  });
});

describe("ArchiveWriter", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });
  const scratch = async (): Promise<string> => {
    const d = await mkdtemp(path.join(tmpdir(), "archival-bot-"));
    dirs.push(d);
    return d;
  };

  it("writes a genesis-anchored chain and verifies", async () => {
    const file = path.join(await scratch(), "archive.ndjson");
    const w = await ArchiveWriter.open(file);
    const r1 = await w.append({
      ts: "2026-07-07T00:00:00.000Z",
      roomId: "!r:x",
      eventId: "$e1",
      sender: "@a:x",
      type: "m.room.message",
      content: { body: "one" },
      encrypted: true,
    });
    expect(r1.prevHash).toBe(GENESIS_HASH);
    await w.append({
      ts: "2026-07-07T00:00:01.000Z",
      roomId: "!r:x",
      eventId: "$e2",
      sender: "@a:x",
      type: "m.room.message",
      content: { body: "two" },
      encrypted: true,
    });
    const lines = (await readFile(file, "utf8")).split("\n");
    expect(verifyChain(lines)).toEqual({ ok: true });
    expect(lines.filter((l) => l.trim() !== "")).toHaveLength(2);
  });

  it("continues the chain across a reopen (restart-safe)", async () => {
    const file = path.join(await scratch(), "archive.ndjson");
    const first = await ArchiveWriter.open(file);
    await first.append({
      ts: "2026-07-07T00:00:00.000Z",
      roomId: "!r:x",
      eventId: "$e1",
      sender: "@a:x",
      type: "m.room.message",
      content: { body: "one" },
      encrypted: false,
    });
    const headAfterFirst = first.headHash;

    const second = await ArchiveWriter.open(file);
    expect(second.headHash).toBe(headAfterFirst);
    const r2 = await second.append({
      ts: "2026-07-07T00:00:01.000Z",
      roomId: "!r:x",
      eventId: "$e2",
      sender: "@a:x",
      type: "m.room.message",
      content: { body: "two" },
      encrypted: false,
    });
    expect(r2.prevHash).toBe(headAfterFirst);
    expect(verifyChain((await readFile(file, "utf8")).split("\n"))).toEqual({ ok: true });
  });
});
