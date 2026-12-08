import { useEffect, useRef, useState } from "react";
import type { CSSProperties, HTMLAttributes, ReactNode } from "react";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS, type Transform } from "@dnd-kit/utilities";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { useRooms } from "../../hooks/rooms/useRooms";
import { useChannelSpaces } from "../../hooks/spaces/useChannelSpaces";
import { useChannelSections } from "../../hooks/channels/useChannelSections";
import { groupChannels } from "../../lib/channelSections";
import { filterByName } from "../../lib/format";
import { Dialog } from "../primitives/Dialog";
import { PlusIcon } from "../primitives/icons";
import { CategorySection } from "./CategorySection";
import { dispatchDragIntent, interpretDragEnd } from "./channelDragReducer";
import { ChannelRowMenu, type MoveTarget } from "./ChannelRowMenu";
import { RoomAddPanel } from "./RoomAddPanel";
import { RoomListView, RoomRowBody } from "./RoomListView";

/** The catch-all bucket id — channels in no user category live here. */
const CATCH_ALL_ID = "__uncategorized__";

/**
 * Route collisions by what is being dragged: a row (`room:`) can only land on a
 * category body/catch-all droppable (`cat:`), and a category header (`cathdr:`)
 * can only reorder against other headers. Without this split, a section's large
 * sortable rect would out-compete its own body droppable and swallow row drops.
 */
const collisionDetection: CollisionDetection = (args) => {
  const activeId = String(args.active.id);
  if (activeId.startsWith("room:")) {
    // Row → category/catch-all: resolve to where the POINTER is, so a small or
    // bottom target (the "Channels" catch-all) is always reachable. closestCenter
    // would keep picking a taller neighbouring category's center over the catch-all,
    // which is why dragging a channel back out to "Channels" felt impossible.
    const cats = args.droppableContainers.filter((c) => String(c.id).startsWith("cat:"));
    const pointer = pointerWithin({ ...args, droppableContainers: cats });
    return pointer.length > 0 ? pointer : closestCenter({ ...args, droppableContainers: cats });
  }
  // Header → header: sortable reorder by closest center.
  const headers = args.droppableContainers.filter((c) => String(c.id).startsWith("cathdr:"));
  return closestCenter({ ...args, droppableContainers: headers });
};

function translateStyle(transform: Transform | null): CSSProperties | undefined {
  const value = CSS.Translate.toString(transform);
  return value === undefined ? undefined : { transform: value };
}

function sortableStyle(transform: Transform | null, transition: string | undefined): CSSProperties {
  const style: CSSProperties = {};
  const value = CSS.Transform.toString(transform);
  if (value !== undefined) style.transform = value;
  if (transition !== undefined) style.transition = transition;
  return style;
}

/** A category body / catch-all as a drop target for channel rows. */
function DroppableCategoryBody({
  categoryId,
  children,
}: {
  categoryId: string;
  children: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `cat:${categoryId}` });
  return (
    <div ref={setNodeRef} className={isOver ? "rounded-lg ring-2 ring-accent" : ""}>
      {children}
    </div>
  );
}

/**
 * Provides dnd-kit sortable wiring for one category header to its render prop:
 * the whole section is the sortable node (so it animates as it moves), and the
 * header row is the drag handle (`dragHandleProps`).
 */
function SortableCategory({
  categoryId,
  children,
}: {
  categoryId: string;
  children: (sortable: {
    setNodeRef: (node: HTMLElement | null) => void;
    style: CSSProperties;
    dragHandleProps: HTMLAttributes<HTMLElement>;
    dragHandleRef: (node: HTMLElement | null) => void;
  }) => ReactNode;
}) {
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition } = useSortable({
    id: `cathdr:${categoryId}`,
  });
  return (
    <>
      {children({
        setNodeRef,
        style: sortableStyle(transform, transition),
        // Pointer-drag only (keyboard reorder is the ⋮ "Move up/down" menu), so the
        // handle is the category's own collapse button: a press-drag reorders, a plain
        // click collapses — the PointerSensor distance:6 constraint lets the click
        // through, and with no KeyboardSensor an Enter can't hijack into a drag.
        dragHandleProps: { ...listeners },
        dragHandleRef: setActivatorNodeRef,
      })}
    </>
  );
}

/**
 * One channel row: a pointer-draggable `<li>` (`room:<id>`) whose interior is the
 * standard selectable row button plus the "Move to category" overflow menu. The
 * keyboard path across categories is the menu — a keyboard user drags nothing —
 * so drag listeners sit on the `<li>` and never fight the button's Enter/Space.
 */
function DraggableChannelRow({
  room,
  onSelect,
  selected,
  categories,
  onAssign,
  onUnassign,
  readOnly,
  spaceNames,
}: {
  room: RoomDTO;
  spaceNames: string[] | undefined;
  onSelect: (roomId: string) => void;
  selected: boolean;
  categories: MoveTarget[];
  onAssign: (roomId: string, categoryId: string) => void;
  onUnassign: (roomId: string) => void;
  readOnly: boolean;
}) {
  const { setNodeRef, listeners, transform, isDragging } = useDraggable({ id: `room:${room.id}` });
  return (
    <li
      ref={setNodeRef}
      style={translateStyle(transform)}
      {...(listeners ?? {})}
      // Highlight the WHOLE row (button + the trailing options menu) on hover,
      // keyboard focus, and selection — so the active state and the hover state
      // cover the same area instead of leaving the options column un-highlighted.
      className={`flex items-center gap-1 pr-1 [content-visibility:auto] [contain-intrinsic-size:auto_4rem] hover:bg-surface-muted focus-within:bg-surface-muted ${
        selected ? "bg-surface-muted" : ""
      } ${isDragging ? "opacity-50" : ""}`}
    >
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={() => {
          onSelect(room.id);
        }}
        className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left focus:outline-none"
      >
        <RoomRowBody room={room} selected={selected} spaceNames={spaceNames} />
      </button>
      <ChannelRowMenu
        roomId={room.id}
        categories={categories}
        onAssign={onAssign}
        onUnassign={onUnassign}
        disabled={readOnly}
      />
    </li>
  );
}

interface ChannelsNavProps {
  /** Open a channel by id (Shell's `openRoom`). */
  onSelect: (id: string) => void;
  /** Case-insensitive name filter shared with the rest of the Home rail. */
  filter: string;
  /** The open channel, so its row wears the active highlight / `aria-current`. */
  selectedRoomId: string | null;
}

/**
 * The Home rail's categorized channel list: one collapsible {@link CategorySection}
 * per user-defined category (in order), then a `"Channels"` catch-all for
 * everything unassigned. Categories, their order, and channel→category
 * assignments live in per-account global account data via {@link useChannelSections};
 * the channels themselves come from {@link useRooms}. `groupChannels` splits the
 * (name-filtered) channels into the ordered category buckets + the catch-all.
 *
 * Organization is both pointer- and keyboard-driven. A {@link DndContext} makes
 * channel rows draggable into category bodies (assign) or the catch-all
 * (unassign) and makes category headers sortable (reorder) via pointer or the
 * keyboard sensor. The keyboard cross-category path for a row is its
 * {@link ChannelRowMenu} "Move to category" submenu; a header's own menu carries
 * "Move up"/"Move down". Every completed drag funnels through
 * {@link interpretDragEnd} → {@link dispatchDragIntent}.
 */
export function ChannelsNav({ onSelect, filter, selectedRoomId }: ChannelsNavProps) {
  const rooms = useRooms({ isDm: false });
  const channels = useChannelSections();
  const channelSpaces = useChannelSpaces();

  const filtering = filter.trim().length > 0;
  const filtered = filterByName(rooms.data?.items ?? [], filter);
  const grouped = groupChannels(channels.store, filtered, "recent");
  const orderedIds = grouped.categories.map((g) => g.category.id);
  const moveTargets: MoveTarget[] = grouped.categories.map((g) => ({
    id: g.category.id,
    name: g.category.name,
  }));

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  // The id of the row/header currently being dragged, so the DragOverlay can
  // render a floating preview of it.
  const [activeId, setActiveId] = useState<string | null>(null);

  function onDragStart(event: DragStartEvent): void {
    setActiveId(String(event.active.id));
  }
  function onDragCancel(): void {
    setActiveId(null);
  }
  function onDragEnd(event: DragEndEvent): void {
    setActiveId(null);
    const intent = interpretDragEnd(
      String(event.active.id),
      event.over ? String(event.over.id) : null,
      orderedIds,
    );
    dispatchDragIntent(intent, channels);
  }

  // Per-section collapse, keyed by category id (and the catch-all id). Filtering
  // force-expands every section so matches are never hidden behind a fold.
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const isCollapsed = (id: string): boolean => !filtering && (collapsed[id] ?? false);
  const toggleCollapse = (id: string): void => {
    setCollapsed((c) => ({ ...c, [id]: !(c[id] ?? false) }));
  };

  // The bottom "New category" control: a button that reveals an inline input.
  const [creatingCategory, setCreatingCategory] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState("");
  const newCategoryRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (creatingCategory) newCategoryRef.current?.focus();
  }, [creatingCategory]);

  function cancelNewCategory(): void {
    setCreatingCategory(false);
    setNewCategoryName("");
  }
  function commitNewCategory(): void {
    const name = newCategoryName.trim();
    if (name.length > 0) channels.createCategory(name);
    cancelNewCategory();
  }

  // Quick-add: the "+" on a section opens one shared dialog. `pendingCategoryId`
  // remembers which section asked (a real category id, or null for the catch-all)
  // so a created/joined channel can be assigned into it on resolve.
  const [pendingCategoryId, setPendingCategoryId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  function openAdd(categoryId: string | null): void {
    setPendingCategoryId(categoryId);
    setAddOpen(true);
  }
  function closeAdd(): void {
    setAddOpen(false);
    setPendingCategoryId(null);
  }
  function onChannelAdded(roomId: string): void {
    if (pendingCategoryId !== null) channels.assign(roomId, pendingCategoryId);
    onSelect(roomId);
    closeAdd();
  }

  // Swap a category with its neighbour `delta` slots away, persisting the new
  // full order. Bounds-checked so the ends have no move-up / move-down. This is
  // the keyboard-only cross-position path for headers, which cannot drag across.
  function reorder(id: string, delta: number): void {
    const from = orderedIds.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= orderedIds.length) return;
    const next = [...orderedIds];
    const a = next[from];
    const b = next[to];
    if (a === undefined || b === undefined) return;
    next[from] = b;
    next[to] = a;
    channels.reorderCategories(next);
  }

  const showCatchAll = !filtering || grouped.uncategorized.length > 0;

  function renderRow(room: RoomDTO): ReactNode {
    return (
      <DraggableChannelRow
        key={room.id}
        room={room}
        spaceNames={channelSpaces.get(room.id)}
        onSelect={onSelect}
        selected={room.id === selectedRoomId}
        categories={moveTargets}
        onAssign={channels.assign}
        onUnassign={channels.unassign}
        readOnly={channels.readOnly}
      />
    );
  }

  const activeRoom = activeId?.startsWith("room:")
    ? filtered.find((r) => `room:${r.id}` === activeId)
    : undefined;
  const activeCategory = activeId?.startsWith("cathdr:")
    ? grouped.categories.find((g) => `cathdr:${g.category.id}` === activeId)?.category
    : undefined;

  return (
    <>
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragCancel={onDragCancel}
      >
        <SortableContext
          items={orderedIds.map((id) => `cathdr:${id}`)}
          strategy={verticalListSortingStrategy}
        >
          {grouped.categories.map((group, index) => {
            const cat = group.category;
            // While filtering, a category with no match collapses out of the way.
            if (filtering && group.rooms.length === 0) return null;
            return (
              <SortableCategory key={cat.id} categoryId={cat.id}>
                {({ setNodeRef, style, dragHandleProps, dragHandleRef }) => (
                  <div ref={setNodeRef} style={style}>
                    <CategorySection
                      id={cat.id}
                      title={cat.name}
                      collapsed={isCollapsed(cat.id)}
                      dragHandleProps={dragHandleProps}
                      dragHandleRef={dragHandleRef}
                      onToggleCollapse={() => {
                        toggleCollapse(cat.id);
                      }}
                      onAddChannel={() => {
                        openAdd(cat.id);
                      }}
                      onRename={(name) => {
                        channels.renameCategory(cat.id, name);
                      }}
                      onDelete={() => {
                        channels.deleteCategory(cat.id);
                      }}
                      {...(index > 0
                        ? {
                            onMoveUp: () => {
                              reorder(cat.id, -1);
                            },
                          }
                        : {})}
                      {...(index < grouped.categories.length - 1
                        ? {
                            onMoveDown: () => {
                              reorder(cat.id, 1);
                            },
                          }
                        : {})}
                    >
                      <DroppableCategoryBody categoryId={cat.id}>
                        <RoomListView
                          isLoading={rooms.isLoading}
                          isError={rooms.isError}
                          errorMessage={rooms.error?.message}
                          items={group.rooms}
                          onSelect={onSelect}
                          selectedRoomId={selectedRoomId}
                          loadingLabel="Loading channels…"
                          errorLabel="Couldn't load channels"
                          emptyMessage="No channels in this category yet."
                          renderRow={renderRow}
                        />
                      </DroppableCategoryBody>
                    </CategorySection>
                  </div>
                )}
              </SortableCategory>
            );
          })}
        </SortableContext>

        {showCatchAll && (
          <CategorySection
            id={CATCH_ALL_ID}
            title="Channels"
            collapsed={isCollapsed(CATCH_ALL_ID)}
            onToggleCollapse={() => {
              toggleCollapse(CATCH_ALL_ID);
            }}
            onAddChannel={() => {
              openAdd(null);
            }}
          >
            <DroppableCategoryBody categoryId={CATCH_ALL_ID}>
              <RoomListView
                isLoading={rooms.isLoading}
                isError={rooms.isError}
                errorMessage={rooms.error?.message}
                items={grouped.uncategorized}
                onSelect={onSelect}
                selectedRoomId={selectedRoomId}
                loadingLabel="Loading channels…"
                errorLabel="Couldn't load channels"
                emptyMessage={
                  filtering
                    ? "No channels match your filter."
                    : "No channels yet. Join one from another client and it'll appear here."
                }
                renderRow={renderRow}
              />
            </DroppableCategoryBody>
          </CategorySection>
        )}

        <DragOverlay>
          {activeRoom ? (
            <div className="flex items-center gap-3 rounded-lg border border-border bg-surface px-4 py-3 shadow-elevated">
              <RoomRowBody
                room={activeRoom}
                selected={false}
                spaceNames={channelSpaces.get(activeRoom.id)}
              />
            </div>
          ) : activeCategory ? (
            <div className="rounded bg-surface px-2 py-1 text-xs font-semibold uppercase tracking-wide text-fg shadow-elevated">
              {activeCategory.name}
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>

      {!filtering &&
        (creatingCategory ? (
          <input
            ref={newCategoryRef}
            aria-label="New category name"
            value={newCategoryName}
            placeholder="Category name"
            onChange={(e) => {
              setNewCategoryName(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitNewCategory();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelNewCategory();
              }
            }}
            onBlur={cancelNewCategory}
            className="mx-1 rounded bg-surface px-2 py-1 text-xs font-semibold uppercase tracking-wide text-fg outline-none ring-1 ring-accent"
          />
        ) : (
          <button
            type="button"
            onClick={() => {
              setCreatingCategory(true);
            }}
            className="mx-1 flex items-center gap-1.5 rounded px-2 py-1 text-left text-xs font-medium text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
          >
            <PlusIcon />
            New category
          </button>
        ))}

      <Dialog open={addOpen} onClose={closeAdd} title="Add channel">
        <RoomAddPanel onDone={onChannelAdded} />
      </Dialog>
    </>
  );
}
