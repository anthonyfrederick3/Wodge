import { describe, it, expect } from "vitest";
import { EncryptedSearchIndex, type IndexedMessage } from "./encrypted-search-index";

function msg(overrides: Partial<IndexedMessage> & { eventId: string }): IndexedMessage {
  return {
    roomId: "!enc:agency.gov",
    senderId: "@alice:agency.gov",
    ts: 1_000,
    body: "hello",
    msgType: "m.text",
    ...overrides,
  };
}

describe("EncryptedSearchIndex", () => {
  it("stores entries and returns them newest first", () => {
    const index = new EncryptedSearchIndex();
    index.add([
      msg({ eventId: "$a", ts: 1 }),
      msg({ eventId: "$c", ts: 3 }),
      msg({ eventId: "$b", ts: 2 }),
    ]);
    expect(index.entriesFor(null).map((e) => e.eventId)).toEqual(["$c", "$b", "$a"]);
  });

  it("dedupes by event id (re-adding does not duplicate or overwrite)", () => {
    const index = new EncryptedSearchIndex();
    index.add([msg({ eventId: "$a", body: "original" })]);
    const added = index.add([msg({ eventId: "$a", body: "changed" })]);
    expect(added).toBe(0);
    expect(index.size).toBe(1);
    expect(index.entriesFor(null)[0]?.body).toBe("original");
  });

  it("filters entries to the requested rooms", () => {
    const index = new EncryptedSearchIndex();
    index.add([msg({ eventId: "$a", roomId: "!one:x" }), msg({ eventId: "$b", roomId: "!two:x" })]);
    const hits = index.entriesFor(new Set(["!two:x"]));
    expect(hits.map((e) => e.eventId)).toEqual(["$b"]);
  });

  it("caps total entries, preferring the NEWEST messages", () => {
    const index = new EncryptedSearchIndex(3);
    index.add([
      msg({ eventId: "$t10", ts: 10 }),
      msg({ eventId: "$t20", ts: 20 }),
      msg({ eventId: "$t30", ts: 30 }),
    ]);
    // Older than everything held + index full → rejected (backward crawl hits the cap).
    expect(index.add([msg({ eventId: "$t5", ts: 5 })])).toBe(0);
    expect(index.size).toBe(3);
    // Newer than the oldest held → admitted by evicting the oldest.
    expect(index.add([msg({ eventId: "$t40", ts: 40 })])).toBe(1);
    expect(index.entriesFor(null).map((e) => e.eventId)).toEqual(["$t40", "$t30", "$t20"]);
  });

  it("removes an entry (redaction) and clears everything (logout)", () => {
    const index = new EncryptedSearchIndex();
    index.add([msg({ eventId: "$a" }), msg({ eventId: "$b", ts: 2 })]);
    index.remove("$a");
    expect(index.entriesFor(null).map((e) => e.eventId)).toEqual(["$b"]);
    index.clear();
    expect(index.size).toBe(0);
    expect(index.entriesFor(null)).toEqual([]);
  });

  it("tracks per-room crawl state, reset by clear()", () => {
    const index = new EncryptedSearchIndex();
    expect(index.crawlState("!enc:x")).toEqual({ token: null, done: false });
    index.setCrawlState("!enc:x", { token: "t123", done: false });
    expect(index.crawlState("!enc:x")).toEqual({ token: "t123", done: false });
    index.setCrawlState("!enc:x", { token: null, done: true });
    expect(index.crawlState("!enc:x").done).toBe(true);
    index.clear();
    expect(index.crawlState("!enc:x")).toEqual({ token: null, done: false });
  });
});
