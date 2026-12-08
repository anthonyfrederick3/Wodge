import { describe, it, expect } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { DataLayerEvent } from "@chat/contracts/events";
import { createQueryClient, installDataLayerEventHandlers } from "../../lib/query";
import { useConnectionStatus } from "./useConnectionStatus";

/**
 * Minimal data layer whose only job is to record `subscribe` handlers so the
 * test can drive `session.state` events through the real central router. The
 * hook reads the resulting cache entry — it never touches the data layer.
 */
function fakeLayer() {
  const handlers = new Map<string, Set<(e: DataLayerEvent) => void>>();
  const layer = {
    subscribe(event: string, handler: (e: DataLayerEvent) => void) {
      const set = handlers.get(event) ?? new Set<(e: DataLayerEvent) => void>();
      set.add(handler);
      handlers.set(event, set);
      return () => {
        set.delete(handler);
      };
    },
  } as unknown as MatrixDataLayer;
  const emit = (event: DataLayerEvent) => {
    for (const h of handlers.get(event.type) ?? []) h(event);
  };
  return { layer, emit };
}

function harness() {
  const queryClient = createQueryClient();
  const { layer, emit } = fakeLayer();
  installDataLayerEventHandlers(layer, queryClient);
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return { Wrapper, emit };
}

describe("useConnectionStatus", () => {
  it("reports 'connecting' before any session.state event arrives", () => {
    const { Wrapper } = harness();
    const { result } = renderHook(() => useConnectionStatus(), { wrapper: Wrapper });
    expect(result.current.state).toBe("connecting");
  });

  it("reflects the latest session.state transition", async () => {
    const { Wrapper, emit } = harness();
    const { result } = renderHook(() => useConnectionStatus(), { wrapper: Wrapper });

    act(() => {
      emit({ type: "session.state", state: "offline" });
    });
    await waitFor(() => {
      expect(result.current.state).toBe("offline");
    });

    act(() => {
      emit({ type: "session.state", state: "online" });
    });
    await waitFor(() => {
      expect(result.current.state).toBe("online");
    });
  });

  it("carries the AppError on an error transition", async () => {
    const { Wrapper, emit } = harness();
    const { result } = renderHook(() => useConnectionStatus(), { wrapper: Wrapper });

    act(() => {
      emit({
        type: "session.state",
        state: "error",
        error: { code: "NetworkError", message: "Sync failed", recoverable: true },
      });
    });

    await waitFor(() => {
      expect(result.current.state).toBe("error");
    });
    if (result.current.state !== "error") throw new Error("expected error state");
    expect(result.current.error).toEqual({
      code: "NetworkError",
      message: "Sync failed",
      recoverable: true,
    });
  });
});
