import { useState } from "react";
import { useDestroyRoom, useServerRooms } from "../../hooks/admin/useServerAdmin";
import { ActionMenu, ActionMenuItem } from "../primitives/ActionMenu";
import { Badge } from "../primitives/Badge";
import { FilterableList } from "../primitives/FilterableList";
import { InlineConfirm } from "../primitives/InlineConfirm";
import { InlineError } from "../primitives/InlineError";

/**
 * The manage console's server-level Rooms view (M8, model A): every room on
 * the homeserver via the Admin API — including rooms the admin never joined —
 * with the one action this slice ships: destroy (remove all local members and
 * purge history). Destroy is irreversible, so it sits behind a two-step
 * confirm that names the room; the homeserver authorizes the call itself.
 */
export function ManageServerRooms() {
  const rooms = useServerRooms();
  const destroy = useDestroyRoom();
  const [confirming, setConfirming] = useState<string | null>(null);

  const closeConfirm = (): void => {
    setConfirming(null);
    destroy.reset();
  };

  return (
    <FilterableList
      items={rooms.data ?? []}
      isLoading={rooms.isLoading}
      isError={rooms.isError}
      errorMessage={rooms.error?.message}
      matches={(room, needle) =>
        room.roomId.toLowerCase().includes(needle) ||
        (room.name ?? "").toLowerCase().includes(needle)
      }
      getKey={(room) => room.roomId}
      filterLabel="Filter server rooms"
      filterPlaceholder="Filter rooms…"
      loadingLabel="Loading rooms…"
      errorLabel="Couldn’t load rooms"
      emptyLabel="No rooms."
      noMatchLabel="No room matches."
      intro={
        <p className="text-sm text-fg-muted">
          Every room on this homeserver, joined or not. Destroying a room removes its members and
          purges its history from the server — it cannot be undone.
        </p>
      }
      renderRow={(room) => (
        <>
          <div className="flex items-center gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{room.name ?? room.roomId}</p>
                <p className="truncate text-xs text-fg-muted">
                  {room.roomId} ·{" "}
                  {room.joinedMembers === 1 ? "1 member" : `${String(room.joinedMembers)} members`}
                </p>
              </div>
              {room.isSpace && <Badge>space</Badge>}
              {room.encrypted && <Badge title="End-to-end encrypted">e2ee</Badge>}
              {room.isPublic && <Badge>public</Badge>}
            </div>
            {confirming !== room.roomId && (
              <ActionMenu label={`Manage ${room.name ?? room.roomId}`}>
                <ActionMenuItem
                  danger
                  onSelect={() => {
                    closeConfirm();
                    setConfirming(room.roomId);
                  }}
                >
                  Destroy room
                </ActionMenuItem>
              </ActionMenu>
            )}
          </div>
          {confirming === room.roomId && (
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
              <InlineConfirm
                question={`Destroy ${room.name ?? room.roomId}? Members are removed and its history is purged — this cannot be undone.`}
                confirmLabel="Destroy"
                busyLabel="Destroying…"
                busy={destroy.isPending}
                onConfirm={() => {
                  destroy.mutate(room.roomId, { onSuccess: closeConfirm });
                }}
                onCancel={closeConfirm}
              />
            </div>
          )}
          {confirming === room.roomId && destroy.isError && (
            <InlineError>{destroy.error.message}</InlineError>
          )}
        </>
      )}
    />
  );
}
