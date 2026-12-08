import type { SpaceSelection } from "./SpaceRail";

/**
 * The path from a top-level space down to the currently-open sub-space. Each
 * ancestor is a button that navigates back up to that level (`onNavigate` with
 * its index); the last segment is the current space (plain text). Renders inline
 * in the conversation-rail header in place of the single space name.
 */
export function SpaceBreadcrumb({
  path,
  onNavigate,
}: {
  path: SpaceSelection[];
  onNavigate: (index: number) => void;
}) {
  return (
    <nav
      aria-label="Space path"
      className="flex min-w-0 items-center gap-1 px-1 text-sm font-semibold tracking-tight"
    >
      {path.map((space, i) => {
        const isLast = i === path.length - 1;
        return (
          <span key={`${String(i)}:${space.id}`} className="flex min-w-0 items-center gap-1">
            {i > 0 && (
              <span aria-hidden="true" className="shrink-0 text-fg-muted">
                ›
              </span>
            )}
            {isLast ? (
              <span className="truncate" aria-current="page">
                {space.name}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => {
                  onNavigate(i);
                }}
                className="truncate text-fg-muted hover:text-fg focus:text-fg focus:outline-none"
              >
                {space.name}
              </button>
            )}
          </span>
        );
      })}
    </nav>
  );
}
