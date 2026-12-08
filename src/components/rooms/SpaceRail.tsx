import { useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useSpaces } from "../../hooks/spaces/useSpaces";
import { MediaAvatar } from "../primitives/MediaAvatar";

/** The selected space (id + name), or `null` for Home. */
export interface SpaceSelection {
  id: string;
  name: string;
}

/**
 * The far-left icon rail: a Home button (the global Direct messages | Rooms
 * views), one icon per space the user is in, and an "Add space" affordance at
 * the bottom. Selecting a space scopes the conversation rail to that space's
 * rooms; Home (`null`) shows everything. Reads `useSpaces`, which refreshes on
 * `room.updated` / `room.removed`.
 *
 * Always rendered (even with zero spaces) so the Add-space affordance — the
 * primary way to create/join a space — is always reachable; it can be collapsed
 * to a thin strip so it doesn't waste width.
 */
export function SpaceRail({
  selectedSpaceId,
  onSelect,
  onAddSpace,
}: {
  selectedSpaceId: string | null;
  onSelect: (space: SpaceSelection | null) => void;
  /** Open the "Add space" flow (create / join a space). */
  onAddSpace: () => void;
}) {
  const spaces = useSpaces();
  const items = spaces.data?.items ?? [];
  const [collapsed, setCollapsed] = useState(false);

  // --- The sliding indicator: SELECTION ONLY ---
  //
  // It followed hover as well, and the rail's 8px gaps made that jitter: hover
  // the bottom space and the bar slides down; drag the pointer up and the few
  // pixels BETWEEN two buttons hover nothing, so it flew back to the selected
  // item; enter the next button and it dives down again. A pointer crossing
  // three spaces produced five journeys.
  //
  // The deeper problem is that it was saying something already said. Each
  // button carries a hover border — that is what "you are pointing at this"
  // looks like here. This bar answers a different question, "where are you",
  // and a control that answers two questions answers neither while the
  // pointer moves. So it tracks the selection, holds still under the pointer,
  // and the border keeps doing its own job.
  const activeKey = selectedSpaceId ?? "home";
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const [pill, setPill] = useState<{ top: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const el = buttonRefs.current.get(activeKey);
      if (!el) {
        setPill(null);
        return;
      }
      const height = 36; // h-9
      setPill({ top: el.offsetTop + (el.offsetHeight - height) / 2 });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("resize", measure);
    };
  }, [activeKey, items.length, collapsed]);

  /** Registers a rail button so the indicator can measure the selected one. */
  const pillTargetProps = (key: string) => ({
    ref: (el: HTMLButtonElement | null) => {
      if (el) buttonRefs.current.set(key, el);
      else buttonRefs.current.delete(key);
    },
  });

  if (collapsed) {
    return (
      <div className="flex w-8 shrink-0 flex-col items-center border-r border-border bg-surface-muted/40 py-3">
        <button
          type="button"
          aria-label="Show spaces"
          aria-expanded={false}
          onClick={() => {
            setCollapsed(false);
          }}
          className="rounded p-1 text-fg-muted hover:bg-surface-muted hover:text-fg focus:outline-none focus:ring-2 focus:ring-primary"
        >
          »
        </button>
      </div>
    );
  }

  return (
    <nav
      aria-label="Spaces"
      className="relative flex w-16 shrink-0 flex-col items-center gap-2 overflow-y-auto border-r border-border bg-surface-muted/40 py-3"
    >
      {/* Sliding active indicator. Mounted only once measured, so the first
          placement doesn't transition; later moves animate (transform/height). */}
      {pill ? (
        <span
          aria-hidden="true"
          // Only `transform` transitions now: with one height there is nothing
          // else to animate, and the move it makes is a real selection change
          // rather than pointer noise.
          className="pointer-events-none absolute top-0 left-0.5 h-9 w-1 rounded-full bg-fg transition-transform duration-200 ease-out"
          style={{ transform: `translateY(${String(pill.top)}px)` }}
        />
      ) : null}
      {/* Collapse toggle pinned at the top — same position as the expand toggle
          in the collapsed strip, so it doesn't jump between states. */}
      <button
        type="button"
        aria-label="Hide spaces"
        aria-expanded={true}
        onClick={() => {
          setCollapsed(true);
        }}
        className="rounded p-1 text-fg-muted hover:bg-surface-muted hover:text-fg focus:outline-none focus:ring-2 focus:ring-primary"
      >
        «
      </button>

      <SpaceButton
        label="Home"
        active={selectedSpaceId === null}
        onClick={() => {
          onSelect(null);
        }}
        {...pillTargetProps("home")}
      >
        <span
          aria-hidden="true"
          className="flex size-10 items-center justify-center rounded-full bg-border text-lg text-fg"
        >
          ⌂
        </span>
      </SpaceButton>

      {items.map((space) => (
        <SpaceButton
          key={space.id}
          label={space.name}
          active={selectedSpaceId === space.id}
          onClick={() => {
            onSelect({ id: space.id, name: space.name });
          }}
          {...pillTargetProps(space.id)}
        >
          <MediaAvatar name={space.name} mxc={space.avatarMxc} />
        </SpaceButton>
      ))}

      {/* Add space — grouped with the space icons (a dashed "+" tile), so
          creating/joining a space lives with spaces, not under the room list. */}
      <button
        type="button"
        aria-label="Add space"
        title="Add a space: a group of channels and people for a team"
        aria-haspopup="dialog"
        onClick={onAddSpace}
        className="flex size-10 items-center justify-center rounded-full border border-dashed border-border text-lg text-fg-muted transition-colors hover:border-primary hover:text-fg focus:outline-none focus:ring-2 focus:ring-primary"
      >
        ＋
      </button>
    </nav>
  );
}

/** One rail icon: an accessible toggle with a left active-indicator bar. */
function SpaceButton({
  label,
  active,
  onClick,
  children,
  ref,
  onMouseEnter,
  onMouseLeave,
  onFocus,
  onBlur,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  ref?: Ref<HTMLButtonElement>;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
}) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      onClick={onClick}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onFocus={onFocus}
      onBlur={onBlur}
      className={`relative rounded-full transition focus:outline-none focus:ring-2 focus:ring-primary ${
        active ? "ring-2 ring-primary" : "ring-1 ring-border-strong hover:ring-fg-muted"
      }`}
    >
      {children}
    </button>
  );
}
