import { useState } from "react";
import { useRooms } from "../../hooks/rooms/useRooms";
import { useAddRoomToSpace, useRemoveRoomFromSpace } from "../../hooks/rooms/useSpaceChildren";
import { useSpaceTree } from "../../hooks/spaces/useSpaceTree";
import { filterByName } from "../../lib/format";
import { AsyncStates } from "../primitives/AsyncStates";
import { MediaAvatar } from "../primitives/MediaAvatar";
import { InlineError } from "../primitives/InlineError";
import { Input } from "../primitives/Input";

/**
 * The "Manage rooms" dialog body: the user's joined rooms as a checklist where
 * checked = a child of this space (check adds, uncheck removes), plus a per-row
 * Suggested toggle (re-adds with the new flag). Reads `useSpaceTree` for current
 * membership + `useRooms` for the candidates; both refresh on `room.updated`, so
 * the list reflects each add/remove without local state.
 */
export function ManageSpaceRooms({ spaceId }: { spaceId: string }) {
  const rooms = useRooms({ isDm: false });
  const tree = useSpaceTree(spaceId);
  const add = useAddRoomToSpace(spaceId);
  const remove = useRemoveRoomFromSpace(spaceId);
  const [filter, setFilter] = useState("");

  // Child room id → suggested flag (sub-spaces are out of scope for this dialog).
  const childSuggested = new Map(
    (tree.data?.children ?? []).filter((c) => c.kind === "room").map((c) => [c.id, c.suggested]),
  );
  const items = filterByName(rooms.data?.items ?? [], filter);
  const busy = add.isPending || remove.isPending;
  const error = add.error ?? remove.error;

  return (
    <div className="flex min-h-0 flex-col gap-2">
      <Input
        type="search"
        value={filter}
        onChange={(e) => {
          setFilter(e.target.value);
        }}
        placeholder="Filter rooms…"
        aria-label="Filter rooms"
        className="text-sm"
      />
      <AsyncStates
        isLoading={rooms.isLoading || tree.isLoading}
        isError={rooms.isError || tree.isError}
        isEmpty={items.length === 0}
        loadingLabel="Loading rooms…"
        errorLabel="Couldn't load your rooms"
        emptyLabel={
          filter.trim() ? "No rooms match your filter." : "You haven't joined any rooms yet."
        }
      >
        <ul className="-mx-1 max-h-80 overflow-y-auto">
          {items.map((room) => {
            const inSpace = childSuggested.has(room.id);
            const suggested = childSuggested.get(room.id) ?? false;
            return (
              <li key={room.id} className="flex items-center gap-2 px-1 py-1.5">
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 accent-primary"
                    checked={inSpace}
                    disabled={busy}
                    onChange={() => {
                      if (inSpace) remove.mutate(room.id);
                      else add.mutate({ roomId: room.id, suggested: false });
                    }}
                  />
                  <MediaAvatar name={room.name} mxc={room.avatarMxc} size="sm" />
                  <span className="min-w-0 flex-1 truncate text-sm">{room.name}</span>
                </label>
                {inSpace && (
                  <button
                    type="button"
                    aria-pressed={suggested}
                    disabled={busy}
                    onClick={() => {
                      add.mutate({ roomId: room.id, suggested: !suggested });
                    }}
                    className={`shrink-0 rounded px-2 py-1 text-xs font-medium transition-colors ${
                      suggested
                        ? "bg-primary text-primary-fg"
                        : "border border-border text-fg-muted hover:text-fg"
                    }`}
                  >
                    {suggested ? "Suggested" : "Suggest"}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </AsyncStates>
      {error && <InlineError>{error.message}</InlineError>}
      <p className="px-1 text-xs text-fg-muted">
        Checked rooms belong to this space. “Suggested” rooms are highlighted to new members.
      </p>
    </div>
  );
}
