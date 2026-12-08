import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useRedactEvent, useRedactMessage } from "./useRedactMessage";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useRedactMessage", () => {
  it("calls dataLayer.redactMessage with the event id and reason", async () => {
    const redactMessage = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useRedactMessage(), {
      wrapper: wrapper({ redactMessage }),
    });
    result.current.mutate({ roomId: "!r:server", eventId: "$e", reason: null });
    await waitFor(() => {
      expect(redactMessage).toHaveBeenCalledWith("!r:server", "$e", null);
    });
  });
});

describe("useRedactEvent", () => {
  it("calls dataLayer.redactEvent with the room id, event id, and reason", async () => {
    const redactEvent = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useRedactEvent(), {
      wrapper: wrapper({ redactEvent }),
    });
    result.current.mutate({ roomId: "!r:hs", eventId: "$e", reason: "spam" });
    await waitFor(() => {
      expect(redactEvent).toHaveBeenCalledWith("!r:hs", "$e", "spam");
    });
  });
});
