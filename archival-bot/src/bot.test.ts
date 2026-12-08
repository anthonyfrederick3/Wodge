import { describe, expect, it } from "vitest";
import { inScope, recordFromEvent } from "./bot.js";

describe("inScope", () => {
  it("is everything when the allowlist is null", () => {
    expect(inScope("!anything:x", null)).toBe(true);
  });
  it("respects an explicit allowlist", () => {
    expect(inScope("!a:x", ["!a:x", "!b:x"])).toBe(true);
    expect(inScope("!c:x", ["!a:x", "!b:x"])).toBe(false);
  });
});

describe("recordFromEvent", () => {
  const event = {
    event_id: "$e1",
    sender: "@a:x",
    type: "m.room.message",
    content: { body: "hi", msgtype: "m.text" },
    origin_server_ts: 1_800_000_000_000,
  };

  it("maps a decrypted message event, carrying the encrypted flag + server timestamp", () => {
    const r = recordFromEvent("!r:x", event, true);
    expect(r).toEqual({
      ts: new Date(1_800_000_000_000).toISOString(),
      roomId: "!r:x",
      eventId: "$e1",
      sender: "@a:x",
      type: "m.room.message",
      content: { body: "hi", msgtype: "m.text" },
      encrypted: true,
    });
  });

  it("falls back to the injected clock only when the event lacks a timestamp", () => {
    const r = recordFromEvent("!r:x", { event_id: "$e", sender: "@a:x" }, false, () => 42);
    expect(r.ts).toBe(new Date(42).toISOString());
    expect(r.type).toBe("m.room.message");
    expect(r.content).toEqual({});
  });
});
