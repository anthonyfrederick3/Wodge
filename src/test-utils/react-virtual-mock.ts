import { vi } from "vitest";

// Test double for @tanstack/react-virtual, wired in via vite.config's test.alias.
//
// jsdom has no layout: the real virtualizer measures a 0-height scroll container and
// therefore renders ZERO rows, which would blank every timeline/RoomView test. This
// double renders ALL rows in the window instead (so the unit tests keep asserting on
// data/rendering/dividers), and exposes scrollToIndex as a spy so jump-to-event tests
// can target it. Actual WINDOWING — that only a subset is in the DOM, load-older keeps
// position, stick-to-bottom, jump — is verified in a real browser via Playwright (e2e/).
export const scrollToIndexSpy = vi.fn();

interface VirtualizerOptions {
  count: number;
  getItemKey?: (index: number) => unknown;
}

export function useVirtualizer(opts: VirtualizerOptions) {
  const { count, getItemKey } = opts;
  return {
    getTotalSize: () => count * 72,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey ? getItemKey(index) : index,
        start: index * 72,
        size: 72,
      })),
    measureElement: (_el: Element | null) => undefined,
    scrollToIndex: scrollToIndexSpy,
  };
}
