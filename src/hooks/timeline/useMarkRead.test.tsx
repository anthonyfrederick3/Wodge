import { beforeEach, describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { setPrivateReadReceipts } from "../usePrivacySettings";
import { useMarkRead } from "./useMarkRead";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

// The privacy store is module-level; restore defaults before each test so the
// receipt-kind expectations are independent of order.
beforeEach(() => {
  setPrivateReadReceipts(false);
  window.localStorage.clear();
});

describe("useMarkRead", () => {
  it("calls dataLayer.markRead with the room id and event id, defaulting to a public receipt", async () => {
    const markRead = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useMarkRead(), {
      wrapper: wrapper({ markRead }),
    });
    result.current.mutate({ roomId: "!r:agency.gov", eventId: "$e1" });
    await waitFor(() => {
      expect(markRead).toHaveBeenCalledWith("!r:agency.gov", "$e1", { receiptType: "read" });
    });
  });

  it("sends an m.read.private receipt when the privacy setting is on", async () => {
    setPrivateReadReceipts(true);
    const markRead = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useMarkRead(), {
      wrapper: wrapper({ markRead }),
    });
    result.current.mutate({ roomId: "!r:agency.gov", eventId: "$e1" });
    await waitFor(() => {
      expect(markRead).toHaveBeenCalledWith("!r:agency.gov", "$e1", {
        receiptType: "read.private",
      });
    });
  });
});
