import { describe, it, expect } from "vitest";
import { anchoredScrollTop, isNearBottom } from "./useTimelineScroll";

describe("isNearBottom", () => {
  it("is true at the bottom", () => {
    expect(isNearBottom({ scrollTop: 900, scrollHeight: 1000, clientHeight: 100 })).toBe(true);
  });

  it("is true within the threshold of the bottom", () => {
    // 1000 - 850 - 100 = 50px from bottom, under the default 100px threshold.
    expect(isNearBottom({ scrollTop: 850, scrollHeight: 1000, clientHeight: 100 })).toBe(true);
  });

  it("is false when scrolled up beyond the threshold", () => {
    // 1000 - 500 - 100 = 400px from bottom.
    expect(isNearBottom({ scrollTop: 500, scrollHeight: 1000, clientHeight: 100 })).toBe(false);
  });

  it("respects a custom threshold", () => {
    expect(isNearBottom({ scrollTop: 600, scrollHeight: 1000, clientHeight: 100 }, 300)).toBe(true);
    expect(isNearBottom({ scrollTop: 600, scrollHeight: 1000, clientHeight: 100 }, 200)).toBe(
      false,
    );
  });
});

describe("anchoredScrollTop", () => {
  it("shifts scrollTop down by the height the prepend added", () => {
    // Was scrolled to the top (0) with height 1000; prepend grew it to 1500.
    // Keep the same content visible → scrollTop becomes the 500px that was added.
    expect(anchoredScrollTop({ scrollHeight: 1000, scrollTop: 0 }, 1500)).toBe(500);
  });

  it("preserves a non-zero prior scroll position", () => {
    expect(anchoredScrollTop({ scrollHeight: 1000, scrollTop: 200 }, 1500)).toBe(700);
  });

  it("is a no-op delta when height didn't change", () => {
    expect(anchoredScrollTop({ scrollHeight: 1000, scrollTop: 300 }, 1000)).toBe(300);
  });
});
