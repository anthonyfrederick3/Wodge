import { arrayMove } from "@dnd-kit/sortable";

/**
 * A drag-intent describes what a completed drag gesture *means* in domain terms,
 * decoupled from dnd-kit's id encoding. The component layer (Task 14) translates
 * each intent into `useChannelSections` calls.
 */
export type DragIntent =
  | { kind: "assign"; roomId: string; categoryId: string }
  | { kind: "unassign"; roomId: string }
  | { kind: "reorderCategories"; orderedIds: string[] }
  | { kind: "noop" };

/**
 * The subset of `useChannelSections` a completed drag needs. Kept narrow so
 * {@link dispatchDragIntent} is trivially unit-testable with a plain fake.
 */
export interface DragIntentDispatch {
  assign: (roomId: string, categoryId: string) => void;
  unassign: (roomId: string) => void;
  reorderCategories: (orderedIds: string[]) => void;
}

/**
 * Apply a resolved {@link DragIntent} to the channel-sections mutations. The
 * pure seam between dnd-kit and `useChannelSections`: jsdom has no layout so a
 * real pointer drag can't be hit-tested, so `ChannelsNav`'s `onDragEnd` behaviour
 * is tested by feeding intents straight into this function.
 */
export function dispatchDragIntent(intent: DragIntent, channels: DragIntentDispatch): void {
  switch (intent.kind) {
    case "assign": {
      channels.assign(intent.roomId, intent.categoryId);
      break;
    }
    case "unassign": {
      channels.unassign(intent.roomId);
      break;
    }
    case "reorderCategories": {
      channels.reorderCategories(intent.orderedIds);
      break;
    }
    case "noop":
      break;
  }
}

// dnd-kit id encoding:
//   rows                = `room:<roomId>`
//   category droppables = `cat:<categoryId>`
//   catch-all droppable = `cat:__uncategorized__`
//   category headers    = `cathdr:<categoryId>` (sortable)
const ROOM_PREFIX = "room:";
const CATEGORY_PREFIX = "cat:";
const HEADER_PREFIX = "cathdr:";
const UNCATEGORIZED_ID = "__uncategorized__";

function stripPrefix(value: string, prefix: string): string | null {
  return value.startsWith(prefix) ? value.slice(prefix.length) : null;
}

/**
 * Pure reducer: maps a dnd-kit `{ active.id, over.id }` pair to a `DragIntent`.
 *
 * - Dropping a room row onto the catch-all droppable unassigns it.
 * - Dropping a room row onto any other category droppable assigns it there.
 * - Dropping a category header onto another category header reorders the
 *   category list, computed via an array-move over `orderedCategoryIds`.
 * - Anything else (including no drop target) is a no-op.
 */
export function interpretDragEnd(
  active: string,
  over: string | null,
  orderedCategoryIds: string[],
): DragIntent {
  if (over === null) {
    return { kind: "noop" };
  }

  const activeRoomId = stripPrefix(active, ROOM_PREFIX);
  if (activeRoomId !== null) {
    const overCategoryId = stripPrefix(over, CATEGORY_PREFIX);
    if (overCategoryId === null) {
      return { kind: "noop" };
    }
    if (overCategoryId === UNCATEGORIZED_ID) {
      return { kind: "unassign", roomId: activeRoomId };
    }
    return { kind: "assign", roomId: activeRoomId, categoryId: overCategoryId };
  }

  const activeHeaderId = stripPrefix(active, HEADER_PREFIX);
  if (activeHeaderId !== null) {
    const overHeaderId = stripPrefix(over, HEADER_PREFIX);
    if (overHeaderId === null) {
      return { kind: "noop" };
    }
    const fromIndex = orderedCategoryIds.indexOf(activeHeaderId);
    const toIndex = orderedCategoryIds.indexOf(overHeaderId);
    if (fromIndex === -1 || toIndex === -1) {
      return { kind: "noop" };
    }
    return {
      kind: "reorderCategories",
      orderedIds: arrayMove(orderedCategoryIds, fromIndex, toIndex),
    };
  }

  return { kind: "noop" };
}
