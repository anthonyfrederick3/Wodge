/**
 * Indexed access that fails loudly. Mirrors `src/test-utils/at.ts`; kept local
 * because a package must not reach into the application's source tree.
 */
export function at<T>(items: readonly T[], index = 0): T {
  const value = items[index];
  if (value === undefined) {
    throw new Error(
      `expected an element at index ${String(index)}, but the array has ${String(items.length)}`,
    );
  }
  return value;
}
