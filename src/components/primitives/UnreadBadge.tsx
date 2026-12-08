import { useEffect, useState } from "react";

/** How long the collapse-on-clear transition runs before the badge unmounts. */
const COLLAPSE_MS = 140;

/**
 * The unread-count pill (dossier demo 09). Renders nothing when there's
 * nothing unread.
 *
 * - Scale-pop (`animate-badge-pop`) whenever the count INCREASES — the span is
 *   remounted via `key` so consecutive increments re-trigger the animation,
 *   while decreases and prop-stable re-renders stay still.
 * - Mention variant: when `highlight` (mentions) is non-zero the badge turns
 *   danger-toned and the text gains a literal `@` — tone + symbol, never
 *   color alone.
 * - Collapse-on-clear: when the count hits 0 the last value stays mounted for
 *   ~140ms with a scale-0/opacity-0 transition instead of vanishing.
 */
export function UnreadBadge({
  total,
  highlight = 0,
  variant = "count",
}: {
  total: number;
  highlight?: number;
  variant?: "count" | "dot";
}) {
  // What's actually rendered — trails the props during collapse-on-clear.
  // `popped` latches whether the last change was an increase, so the pop class
  // survives unrelated re-renders (it only re-triggers via the key remount).
  const [rendered, setRendered] = useState({ total, highlight, popped: false });
  const [collapsing, setCollapsing] = useState(false);

  useEffect(() => {
    if (total > 0) {
      setRendered((r) =>
        r.total === total && r.highlight === highlight
          ? r
          : { total, highlight, popped: total > r.total },
      );
      setCollapsing(false);
      return undefined;
    }
    if (rendered.total <= 0) return undefined; // nothing left to clear
    // The count hit 0: keep the last value mounted briefly to collapse out.
    setCollapsing(true);
    const timer = setTimeout(() => {
      setRendered({ total: 0, highlight: 0, popped: false });
      setCollapsing(false);
    }, COLLAPSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [total, highlight, rendered.total]);

  if (rendered.total <= 0) return null;

  const mention = rendered.highlight > 0;

  // Dot mode: a bare dot for plain unread; the mention pill is rendered
  // unchanged via the shared path below when there are mentions.
  if (variant === "dot" && !mention) {
    return <span aria-label="Unread" className="inline-block h-2 w-2 rounded-full bg-primary" />;
  }

  return (
    <span
      key={rendered.total}
      aria-label={
        mention
          ? `${String(rendered.total)} unread, ${String(rendered.highlight)} mentions`
          : `${String(rendered.total)} unread`
      }
      className={`min-w-6 rounded-full px-2 py-0.5 text-center text-xs font-medium transition-[transform,opacity] duration-fast ease-out ${
        mention ? "bg-danger text-white" : "bg-primary text-primary-fg"
      } ${rendered.popped ? "animate-badge-pop" : ""} ${collapsing ? "scale-0 opacity-0" : ""}`}
    >
      {mention ? `@ ${String(rendered.total)}` : rendered.total}
    </span>
  );
}
