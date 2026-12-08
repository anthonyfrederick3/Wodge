/**
 * Indexed access that fails loudly instead of yielding `undefined`.
 *
 * Under `noUncheckedIndexedAccess` a test doing `items[0].field` no longer
 * compiles. The alternatives are worse: `items[0]!` is banned by lint, and
 * `items[0]?.field` turns "the array was empty" into a passing assertion
 * against `undefined`. This narrows the type AND names the failure.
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
