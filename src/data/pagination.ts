import type { Page } from "@chat/contracts/dtos/page";

/**
 * Slice an in-memory array into a `Page` using a numeric-offset cursor. The
 * cursor is the next start index as a string; absent `nextCursor` means the
 * last page. Shared by the data layers' in-memory list endpoints.
 */
export function paginate<T>(items: readonly T[], cursor: string | null, limit: number): Page<T> {
  const start = cursor === null ? 0 : Number.parseInt(cursor, 10);
  const safeStart = Number.isFinite(start) && start >= 0 ? start : 0;
  const end = Math.min(items.length, safeStart + limit);
  const slice = items.slice(safeStart, end);
  return end < items.length ? { items: slice, nextCursor: String(end) } : { items: slice };
}
