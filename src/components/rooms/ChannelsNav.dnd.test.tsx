import { describe, it, expect, vi } from "vitest";
import { dispatchDragIntent, interpretDragEnd } from "./channelDragReducer";

/**
 * jsdom has no layout, so a real dnd-kit pointer drag can't be hit-tested here.
 * The drag behaviour is instead verified at its pure seam: {@link interpretDragEnd}
 * (dnd ids → intent) composed with {@link dispatchDragIntent} (intent →
 * `useChannelSections` calls), which together are exactly what `ChannelsNav`'s
 * `onDragEnd` runs. Real pointer/keyboard dragging is covered by the e2e spec.
 */
function fakeChannels() {
  return {
    assign: vi.fn(),
    unassign: vi.fn(),
    reorderCategories: vi.fn(),
  };
}

describe("dispatchDragIntent", () => {
  it("routes an assign intent to channels.assign only", () => {
    const channels = fakeChannels();
    dispatchDragIntent({ kind: "assign", roomId: "!r:s", categoryId: "cat-a" }, channels);
    expect(channels.assign).toHaveBeenCalledWith("!r:s", "cat-a");
    expect(channels.unassign).not.toHaveBeenCalled();
    expect(channels.reorderCategories).not.toHaveBeenCalled();
  });

  it("routes an unassign intent to channels.unassign only", () => {
    const channels = fakeChannels();
    dispatchDragIntent({ kind: "unassign", roomId: "!r:s" }, channels);
    expect(channels.unassign).toHaveBeenCalledWith("!r:s");
    expect(channels.assign).not.toHaveBeenCalled();
    expect(channels.reorderCategories).not.toHaveBeenCalled();
  });

  it("routes a reorderCategories intent to channels.reorderCategories only", () => {
    const channels = fakeChannels();
    dispatchDragIntent({ kind: "reorderCategories", orderedIds: ["b", "a"] }, channels);
    expect(channels.reorderCategories).toHaveBeenCalledWith(["b", "a"]);
    expect(channels.assign).not.toHaveBeenCalled();
    expect(channels.unassign).not.toHaveBeenCalled();
  });

  it("does nothing for a noop intent", () => {
    const channels = fakeChannels();
    dispatchDragIntent({ kind: "noop" }, channels);
    expect(channels.assign).not.toHaveBeenCalled();
    expect(channels.unassign).not.toHaveBeenCalled();
    expect(channels.reorderCategories).not.toHaveBeenCalled();
  });
});

describe("onDragEnd path (interpretDragEnd + dispatchDragIntent)", () => {
  it("assigns a row dropped onto a category body", () => {
    const channels = fakeChannels();
    const intent = interpretDragEnd("room:!r:s", "cat:cat-a", ["cat-a", "cat-b"]);
    dispatchDragIntent(intent, channels);
    expect(channels.assign).toHaveBeenCalledWith("!r:s", "cat-a");
  });

  it("unassigns a row dropped onto the catch-all", () => {
    const channels = fakeChannels();
    const intent = interpretDragEnd("room:!r:s", "cat:__uncategorized__", ["cat-a"]);
    dispatchDragIntent(intent, channels);
    expect(channels.unassign).toHaveBeenCalledWith("!r:s");
  });

  it("reorders when a header is dropped onto another header", () => {
    const channels = fakeChannels();
    const intent = interpretDragEnd("cathdr:cat-a", "cathdr:cat-b", ["cat-a", "cat-b"]);
    dispatchDragIntent(intent, channels);
    expect(channels.reorderCategories).toHaveBeenCalledWith(["cat-b", "cat-a"]);
  });

  it("does nothing when a row is dropped nowhere", () => {
    const channels = fakeChannels();
    const intent = interpretDragEnd("room:!r:s", null, ["cat-a"]);
    dispatchDragIntent(intent, channels);
    expect(channels.assign).not.toHaveBeenCalled();
    expect(channels.unassign).not.toHaveBeenCalled();
    expect(channels.reorderCategories).not.toHaveBeenCalled();
  });
});
