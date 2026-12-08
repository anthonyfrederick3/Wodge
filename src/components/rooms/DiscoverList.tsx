import type { ReactNode } from "react";
import type { SpaceRoomDTO } from "@chat/contracts/dtos/spaces";
import { useJoinRoom } from "../../hooks/rooms/useMembership";
import { memberCount } from "../../lib/format";
import { Button } from "../primitives/Button";
import { InlineError } from "../primitives/InlineError";

/**
 * A "things you can join" section for a space: a titled list of candidate
 * children, each row an optional leading icon + name + badges + member count + a
 * Join button that owns the join mutation. Shared by {@link SpaceSuggestedRooms}
 * (joinable rooms) and {@link SpaceDiscoverSubspaces} (joinable sub-spaces) — the
 * caller filters the candidates and handles post-join navigation/invalidation in
 * `onJoined`. Renders nothing when there are no candidates.
 */
export function DiscoverList({
  ariaLabel,
  heading,
  candidates,
  onJoined,
  renderLeading,
  renderBadges,
}: {
  ariaLabel: string;
  heading: string;
  candidates: SpaceRoomDTO[];
  /** Runs after a successful join — navigate, and/or invalidate caches. */
  onJoined: (item: SpaceRoomDTO) => void;
  renderLeading?: (item: SpaceRoomDTO) => ReactNode;
  renderBadges?: (item: SpaceRoomDTO) => ReactNode;
}) {
  const join = useJoinRoom();
  if (candidates.length === 0) return null;

  return (
    <section aria-label={ariaLabel} className="flex flex-col gap-1">
      <h3 className="px-1 text-xs font-medium uppercase tracking-wide text-fg-muted">{heading}</h3>
      <ul className="flex flex-col">
        {candidates.map((item) => (
          <li key={item.id} className="flex items-center gap-2 px-1 py-1.5">
            {renderLeading?.(item)}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="min-w-0 truncate text-sm">{item.name}</span>
                {renderBadges?.(item)}
              </div>
              <p className="truncate text-xs text-fg-muted">{memberCount(item.memberCount)}</p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              disabled={join.isPending}
              onClick={() => {
                join.mutate(
                  { idOrAlias: item.id },
                  {
                    onSuccess: () => {
                      onJoined(item);
                    },
                  },
                );
              }}
            >
              Join
            </Button>
          </li>
        ))}
      </ul>
      {join.isError && <InlineError>{join.error.message}</InlineError>}
    </section>
  );
}
