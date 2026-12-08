import { describe, it, expect, vi, afterEach } from "vitest";
import { render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { InMemoryDataLayer } from "./in-memory-data-layer";
import { useDataLayer } from "./data-layer-context";
import { DataLayerProvider } from "./data-layer-provider";

function wrap(dataLayer: MatrixDataLayer) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <DataLayerProvider dataLayer={dataLayer}>{children}</DataLayerProvider>;
  };
}

describe("DataLayerProvider + useDataLayer", () => {
  // Any mock installed inside a test is unconditionally cleaned up after,
  // so a failing assertion can't leave a stub in place for subsequent tests.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("makes the provided data layer available to consumers", () => {
    const layer = new InMemoryDataLayer();
    const { result } = renderHook(() => useDataLayer(), { wrapper: wrap(layer) });
    expect(result.current).toBe(layer);
  });

  it("renders children inside the provider", () => {
    const layer = new InMemoryDataLayer();
    const { getByText } = render(
      <DataLayerProvider dataLayer={layer}>
        <span>child rendered</span>
      </DataLayerProvider>,
    );
    expect(getByText("child rendered")).toBeInTheDocument();
  });

  it("throws a clear error when used outside any provider", () => {
    // React logs the error to console even though we catch it via the
    // hook's throw — silence the noise. The afterEach above restores it
    // even if this assertion fails.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => renderHook(() => useDataLayer())).toThrow(
      /useDataLayer called outside of a <DataLayerProvider>/,
    );
  });

  it("two sibling consumers receive the same data layer instance", () => {
    const layer = new InMemoryDataLayer();
    const wrapper = wrap(layer);
    const a = renderHook(() => useDataLayer(), { wrapper });
    const b = renderHook(() => useDataLayer(), { wrapper });
    expect(a.result.current).toBe(b.result.current);
    expect(a.result.current).toBe(layer);
  });
});
