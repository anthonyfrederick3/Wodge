import { useRoom } from "../../hooks/rooms/useRoom";
import { Button } from "../primitives/Button";
import { RoomView } from "./RoomView";

/**
 * What fills the main pane for a selected id. Normally the `RoomView`, but if the
 * id turns out to be a **Space** (no timeline/composer), show a guard with a
 * clear "Open space" action instead of stranding the user on a dead chat screen
 * with a composer. This is the safety net for any path that opens a space id
 * (e.g. accepting a space invite before its type is known).
 */
export function RoomPane({
  roomId,
  onBack,
  onOpenSpace,
  jumpToEventId,
  onJumped,
}: {
  roomId: string;
  onBack: () => void;
  onOpenSpace: (space: { id: string; name: string }) => void;
  /** Scroll to this event once the room's timeline loads it (from global search). */
  jumpToEventId?: string;
  onJumped?: () => void;
}) {
  const room = useRoom(roomId);

  // Until the detail resolves we don't know if this id is a space — show a
  // neutral loading state rather than briefly mounting RoomView (and its
  // composer) for what might be a space. On error, fall through to RoomView,
  // which surfaces the error itself.
  if (room.data === undefined && !room.isError) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-center text-sm text-fg-muted">
        Loading…
      </div>
    );
  }

  if (room.data?.isSpace) {
    const space = room.data;
    return (
      <div className="flex h-full flex-col">
        <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={onBack}
            className="md:hidden"
            aria-label="Back"
          >
            ←
          </Button>
          <h2 className="truncate text-sm font-semibold">{space.name}</h2>
        </header>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="max-w-xs text-sm text-fg-muted">
            “{space.name}” is a space — it groups rooms and has no chat of its own.
          </p>
          <Button
            onClick={() => {
              onOpenSpace({ id: space.id, name: space.name });
            }}
          >
            Open space
          </Button>
        </div>
      </div>
    );
  }

  return (
    <RoomView
      roomId={roomId}
      onBack={onBack}
      {...(jumpToEventId !== undefined ? { jumpToEventId } : {})}
      {...(onJumped !== undefined ? { onJumped } : {})}
    />
  );
}
