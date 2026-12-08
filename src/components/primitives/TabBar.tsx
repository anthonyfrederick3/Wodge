import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * A segmented tab control: one button per tab with a sliding pill under the
 * active one (dossier demo 12). The pill is absolutely positioned and moved
 * with `transform: translateX(...)` + an explicit width, so switching tabs
 * causes zero layout shift. The bar keeps its `rounded-md` shape; the pill
 * uses the bar's inner radius (rounded-md minus the 2px padding).
 *
 * The active button is measured in `useLayoutEffect` and on window resize
 * (rAF-throttled). The first placement happens without a transition so the
 * pill doesn't fly in from x=0 on mount; the transition is enabled right
 * after. Generic over the tab id type. Shared by the add panels (Create /
 * Join), so their tab row stays identical and in one place.
 *
 * `active` may be `null` — no option selected, so no pill and nothing
 * `aria-pressed`. That is how a control reports a stored value that is none of
 * the offered options (a custom invite level, say) without rounding it into one
 * and lying about what the room actually says.
 */
export function TabBar<T extends string>({
  tabs,
  active,
  onSelect,
}: {
  tabs: { id: T; label: string }[];
  active: T | null;
  onSelect: (id: T) => void;
}) {
  const buttonRefs = useRef(new Map<T, HTMLButtonElement>());
  // Pill geometry; null until the active button has been measured.
  const [pill, setPill] = useState<{ x: number; width: number } | null>(null);
  // Transitions are enabled only after the first placement (no mount fly-in).
  const [placed, setPlaced] = useState(false);

  // Identity of the tab SET, by value. Callers pass a fresh array literal every
  // render, so depending on `tabs` itself would re-measure and re-subscribe the
  // resize listener constantly; this changes only when the options really do —
  // which they can, for a caller whose options vary with the viewer's power
  // level. Measuring on `active` alone left the pill at the old offset until
  // something else happened to trigger a resize.
  //
  // The separator is NUL because no tab id can contain one, so ["a b"] and
  // ["a", "b"] cannot collide. Written as the ESCAPE, never as a literal NUL
  // byte: one raw NUL makes git classify this file as binary, and every future
  // diff of it reads "Binary files differ" instead of the change.
  const tabIds = tabs.map((t) => t.id).join("\u0000");

  const measure = useCallback(() => {
    // Only an OFFERED tab can hold the pill. `active` may name a tab that is no
    // longer in the set (or none at all); either way nothing is selected, and a
    // stale pill would keep pointing at whatever was chosen last.
    const offered = tabIds.split("\u0000");
    const btn =
      active !== null && offered.includes(active) ? buttonRefs.current.get(active) : undefined;
    setPill(btn ? { x: btn.offsetLeft, width: btn.offsetWidth } : null);
  }, [active, tabIds]);

  useLayoutEffect(() => {
    measure();
  }, [measure]);

  // Enable the pill's transition on the frame after its first placement.
  useEffect(() => {
    if (pill === null || placed) return undefined;
    const raf = requestAnimationFrame(() => {
      setPlaced(true);
    });
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [pill, placed]);

  // Re-measure on resize, throttled to one measurement per frame.
  useEffect(() => {
    let raf = 0;
    const onResize = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      cancelAnimationFrame(raf);
    };
  }, [measure]);

  return (
    <div className="relative flex min-w-0 gap-1 rounded-md bg-surface-muted p-0.5">
      <span
        aria-hidden="true"
        className={`absolute top-0.5 bottom-0.5 left-0 rounded-[6px] border border-border-strong bg-surface shadow-sm ${
          placed ? "transition-[transform,width] duration-200 ease-out" : ""
        }`}
        style={
          pill === null
            ? { visibility: "hidden" }
            : { width: pill.width, transform: `translateX(${String(pill.x)}px)` }
        }
      />
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          ref={(el) => {
            if (el) buttonRefs.current.set(t.id, el);
            else buttonRefs.current.delete(t.id);
          }}
          aria-pressed={active === t.id}
          onClick={() => {
            onSelect(t.id);
          }}
          className={`relative z-10 flex-1 rounded px-2 py-1 text-xs font-medium transition-[color,transform] duration-fast ease-out active:scale-[0.97] ${
            active === t.id ? "text-fg" : "text-fg-muted hover:text-fg"
          }`}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
