import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { TimelineDTO } from "@chat/contracts/dtos/timeline";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useTimeline } from "./useTimeline";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

const PAGE: TimelineDTO = {
  roomId: "!r:agency.gov",
  events: [],
  prevCursor: "$older",
  nextCursor: null,
};

describe("useTimeline", () => {
  it("fetches the latest `limit` events (default page size 50)", async () => {
    const getTimeline = vi.fn().mockResolvedValue(PAGE);
    const { result } = renderHook(() => useTimeline("!r:agency.gov"), {
      wrapper: wrapper({ getTimeline }),
    });
    await waitFor(() => {
      expect(result.current.data).toEqual(PAGE);
    });
    expect(getTimeline).toHaveBeenCalledWith("!r:agency.gov", null, 50);
  });

  it("requests the given limit when growing the window", async () => {
    const getTimeline = vi.fn().mockResolvedValue(PAGE);
    renderHook(() => useTimeline("!r:agency.gov", 100), {
      wrapper: wrapper({ getTimeline }),
    });
    await waitFor(() => {
      expect(getTimeline).toHaveBeenCalledWith("!r:agency.gov", null, 100);
    });
  });

  it("is disabled (no fetch) when roomId is null", () => {
    const getTimeline = vi.fn();
    const { result } = renderHook(() => useTimeline(null), {
      wrapper: wrapper({ getTimeline }),
    });
    expect(getTimeline).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe("idle");
  });
});
