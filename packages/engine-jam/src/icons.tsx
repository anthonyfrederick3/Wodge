/**
 * The engine's icons, inline for the same reason as everywhere else in this
 * codebase: an SVG shipped as an asset file cannot inherit `currentColor`, so
 * it cannot follow the theme. Named here rather than pasted into component
 * bodies — the app's own `icons.tsx` sets the pattern.
 */

/** A speech bubble — the comment marker riding a shape. */
export function CommentBubbleIcon(): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      width={12}
      height={12}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}
