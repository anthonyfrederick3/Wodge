import { describe, it, expect } from "vitest";
import { EventStatus } from "matrix-js-sdk";
import { bundledAnnotations, reactionFromEvent } from "./reactions";

function fakeReaction(opts: {
  id: string;
  sender: string;
  targetId: string;
  key: string;
  status?: EventStatus | null;
  redacted?: boolean;
}) {
  return {
    getType: () => "m.reaction",
    getId: () => opts.id,
    getSender: () => opts.sender,
    isRedacted: () => opts.redacted ?? false,
    status: opts.status ?? null,
    getRelation: () => ({ rel_type: "m.annotation", event_id: opts.targetId, key: opts.key }),
  };
}

describe("bundledAnnotations", () => {
  it("reads m.reaction chunk entries", () => {
    const event = {
      getServerAggregatedRelation: () => ({
        chunk: [
          { type: "m.reaction", key: "👍", count: 2 },
          { type: "m.reaction", key: "❤️", count: 1 },
        ],
      }),
    };
    expect(bundledAnnotations(event)).toEqual([
      { key: "👍", count: 2 },
      { key: "❤️", count: 1 },
    ]);
  });

  it("returns [] when there is no aggregation", () => {
    expect(bundledAnnotations({ getServerAggregatedRelation: () => undefined })).toEqual([]);
  });
});

describe("reactionFromEvent", () => {
  it("maps a sent reaction", () => {
    const out = reactionFromEvent(
      fakeReaction({ id: "$r", sender: "@a:x", targetId: "$t", key: "👍" }),
    );
    expect(out).toEqual({
      targetId: "$t",
      reaction: { reactionId: "$r", sender: "@a:x", key: "👍", pending: false },
    });
  });

  it("marks SENDING as pending", () => {
    const out = reactionFromEvent(
      fakeReaction({
        id: "$r",
        sender: "@a:x",
        targetId: "$t",
        key: "👍",
        status: EventStatus.SENDING,
      }),
    );
    expect(out?.reaction.pending).toBe(true);
  });

  it("returns null for failed echoes", () => {
    expect(
      reactionFromEvent(
        fakeReaction({
          id: "$r",
          sender: "@a:x",
          targetId: "$t",
          key: "👍",
          status: EventStatus.NOT_SENT,
        }),
      ),
    ).toBeNull();
  });

  it("returns null for redacted reactions", () => {
    expect(
      reactionFromEvent(
        fakeReaction({ id: "$r", sender: "@a:x", targetId: "$t", key: "👍", redacted: true }),
      ),
    ).toBeNull();
  });

  it("returns null for non-reaction events", () => {
    expect(
      reactionFromEvent({
        getType: () => "m.room.message",
        getId: () => "$m",
        getSender: () => "@a:x",
        isRedacted: () => false,
        status: null,
        getRelation: () => null,
      }),
    ).toBeNull();
  });

  it("returns null for an m.reaction with no relation", () => {
    expect(
      reactionFromEvent({
        getType: () => "m.reaction",
        getId: () => "$r",
        getSender: () => "@a:x",
        isRedacted: () => false,
        status: null,
        getRelation: () => null,
      }),
    ).toBeNull();
  });

  it("returns null for a non-annotation relation (e.g. m.replace edit)", () => {
    expect(
      reactionFromEvent({
        getType: () => "m.reaction",
        getId: () => "$r",
        getSender: () => "@a:x",
        isRedacted: () => false,
        status: null,
        getRelation: () => ({ rel_type: "m.replace", event_id: "$t", key: "👍" }),
      }),
    ).toBeNull();
  });

  it("returns null when the annotation is missing its event_id", () => {
    expect(
      reactionFromEvent({
        getType: () => "m.reaction",
        getId: () => "$r",
        getSender: () => "@a:x",
        isRedacted: () => false,
        status: null,
        getRelation: () => ({ rel_type: "m.annotation", key: "👍" }),
      }),
    ).toBeNull();
  });

  it("returns null when the annotation key is not a string", () => {
    expect(
      reactionFromEvent({
        getType: () => "m.reaction",
        getId: () => "$r",
        getSender: () => "@a:x",
        isRedacted: () => false,
        status: null,
        getRelation: () => ({ rel_type: "m.annotation", event_id: "$t" }),
      }),
    ).toBeNull();
  });

  it("returns null when the reaction has no sender", () => {
    expect(
      reactionFromEvent({
        getType: () => "m.reaction",
        getId: () => "$r",
        getSender: () => undefined,
        isRedacted: () => false,
        status: null,
        getRelation: () => ({ rel_type: "m.annotation", event_id: "$t", key: "👍" }),
      }),
    ).toBeNull();
  });
});
