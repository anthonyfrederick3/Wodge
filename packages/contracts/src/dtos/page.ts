/**
 * Cursor-based pagination envelope. Returned from any `list*` method on the
 * MatrixDataLayer. Pass `nextCursor` back as the `cursor` argument to fetch the
 * next page; `undefined` means there are no more pages.
 */
export interface Page<T> {
  items: T[];
  nextCursor?: string;
}
