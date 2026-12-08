import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useMediaBlobUrl } from "./useMediaBlobUrl";
import { clearMediaBlobCache } from "./media-blob-cache";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

const createObjectURL = vi.fn(() => "blob:mock-url");
const revoke = vi.fn();

beforeEach(() => {
  // jsdom lacks object-URL APIs — provide deterministic stubs.
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revoke;
  // The blob cache is module-level; reset it so each test fetches afresh.
  clearMediaBlobCache();
});

afterEach(() => {
  createObjectURL.mockReset();
  createObjectURL.mockReturnValue("blob:mock-url");
  revoke.mockClear();
});

describe("useMediaBlobUrl", () => {
  it("resolves an mxc to an in-memory object URL", async () => {
    const blob = new Blob(["x"]);
    const resolveMedia = vi.fn().mockResolvedValue(blob);
    const { result } = renderHook(() => useMediaBlobUrl("mxc://a/b"), {
      wrapper: wrapper({ resolveMedia }),
    });

    await waitFor(() => {
      expect(result.current).toBe("blob:mock-url");
    });
    expect(resolveMedia).toHaveBeenCalledWith("mxc://a/b");
  });

  it("shares one fetch across consumers of the same mxc", async () => {
    const resolveMedia = vi.fn().mockResolvedValue(new Blob(["x"]));
    const { result } = renderHook(
      () => ({ a: useMediaBlobUrl("mxc://a/b"), b: useMediaBlobUrl("mxc://a/b") }),
      { wrapper: wrapper({ resolveMedia }) },
    );

    await waitFor(() => {
      expect(result.current.a).toBe("blob:mock-url");
      expect(result.current.b).toBe("blob:mock-url");
    });
    // Two consumers, one network round-trip.
    expect(resolveMedia).toHaveBeenCalledTimes(1);
  });

  it("returns undefined (and never fetches) when there's no mxc", () => {
    const resolveMedia = vi.fn();
    const { result } = renderHook(() => useMediaBlobUrl(undefined), {
      wrapper: wrapper({ resolveMedia }),
    });

    expect(result.current).toBeUndefined();
    expect(resolveMedia).not.toHaveBeenCalled();
  });

  it("revokes the object URL on unmount", async () => {
    const resolveMedia = vi.fn().mockResolvedValue(new Blob(["x"]));
    const { result, unmount } = renderHook(() => useMediaBlobUrl("mxc://a/b"), {
      wrapper: wrapper({ resolveMedia }),
    });
    await waitFor(() => {
      expect(result.current).toBe("blob:mock-url");
    });

    unmount();
    expect(revoke).toHaveBeenCalledWith("blob:mock-url");
  });

  it("clears the previous object URL immediately when mxc changes", async () => {
    const first = new Blob(["first"]);
    let resolveSecond!: (blob: Blob) => void;
    const second = new Promise<Blob>((resolve) => {
      resolveSecond = resolve;
    });
    const resolveMedia = vi.fn().mockResolvedValueOnce(first).mockReturnValueOnce(second);
    createObjectURL.mockReturnValueOnce("blob:first-url").mockReturnValueOnce("blob:second-url");

    const { result, rerender } = renderHook(({ mxc }) => useMediaBlobUrl(mxc), {
      initialProps: { mxc: "mxc://a/first" },
      wrapper: wrapper({ resolveMedia }),
    });
    await waitFor(() => {
      expect(result.current).toBe("blob:first-url");
    });

    rerender({ mxc: "mxc://a/second" });

    expect(result.current).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith("blob:first-url");
    resolveSecond(new Blob(["second"]));
    await waitFor(() => {
      expect(result.current).toBe("blob:second-url");
    });
  });
});
