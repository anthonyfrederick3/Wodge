import { useSpaceTree } from "../../hooks/spaces/useSpaceTree";
import { filterByName } from "../../lib/format";
import { Badge } from "../primitives/Badge";
import type { SpaceSelection } from "./SpaceRail";

/**
 * The sub-spaces nested directly under the selected space (`getSpaceTree`
 * children with `kind: "space"`). Clicking one drills into it via `onOpen` — the
 * shell pushes it onto the space breadcrumb. Renders nothing when the space has
 * no sub-spaces, so it stays invisible for the common flat case.
 *
 * Scope: **joined** sub-spaces only. `getSpaceTree` classifies a child by its
 * local SDK room (an unjoined child has no `room_type`, so it falls back to
 * `kind: "room"` and is hidden here). That's deliberate — an unjoined sub-space
 * isn't drillable without a join flow; surfacing discoverable sub-spaces is the
 * job of the planned space discovery/join feature (hierarchy-backed, with join).
 */
export function SpaceSubspacesList({
  spaceId,
  onOpen,
  filter = "",
}: {
  spaceId: string;
  onOpen: (sub: SpaceSelection) => void;
  filter?: string;
}) {
  const tree = useSpaceTree(spaceId);
  const subspaces = filterByName(
    (tree.data?.children ?? []).filter((c) => c.kind === "space"),
    filter,
  );
  if (subspaces.length === 0) return null;

  return (
    <section aria-label="Sub-spaces" className="flex flex-col gap-1">
      <h2 className="px-1 text-xs font-semibold uppercase tracking-wide text-fg-muted">Spaces</h2>
      <ul className="flex flex-col divide-y divide-border rounded-lg border border-border bg-surface">
        {subspaces.map((sub) => (
          <li key={sub.id}>
            <button
              type="button"
              onClick={() => {
                onOpen({ id: sub.id, name: sub.name });
              }}
              className="flex w-full items-center gap-2 px-4 py-3 text-left hover:bg-surface-muted focus:bg-surface-muted focus:outline-none"
            >
              <span className="min-w-0 flex-1 truncate font-medium">{sub.name}</span>
              <Badge>Space</Badge>
              <span aria-hidden="true" className="text-fg-muted">
                ›
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
