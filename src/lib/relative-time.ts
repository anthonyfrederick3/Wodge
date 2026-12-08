/**
 * Format a timestamp (Unix ms) as a short relative label for list rows, e.g.
 * "just now", "5m ago", "3h ago", "2d ago". Non-finite or non-positive input
 * (no recorded activity) yields "no activity".
 */
export function formatRelative(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "no activity";
  const deltaSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (deltaSec < 60) return "just now";
  if (deltaSec < 3600) return `${String(Math.floor(deltaSec / 60))}m ago`;
  if (deltaSec < 86400) return `${String(Math.floor(deltaSec / 3600))}h ago`;
  return `${String(Math.floor(deltaSec / 86400))}d ago`;
}

/** Whether two timestamps (Unix ms) fall on the same local calendar day. */
export function sameDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

/**
 * Label for a day divider: "Today" / "Yesterday" for the two most recent local
 * days relative to `now`, otherwise a full date (e.g. "Monday, June 1, 2026").
 */
export function formatDayDivider(ts: number, now: number): string {
  const startOfLocalDay = (ms: number): number => {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const dayDiff = Math.round((startOfLocalDay(now) - startOfLocalDay(ts)) / 86_400_000);
  if (dayDiff === 0) return "Today";
  if (dayDiff === 1) return "Yesterday";
  return new Date(ts).toLocaleDateString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}
