import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useResendMessage, useCancelMessage } from "./useOutbound";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useResendMessage", () => {
  it("calls dataLayer.resendMessage with the room id and txn id", async () => {
    const resendMessage = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useResendMessage(), {
      wrapper: wrapper({ resendMessage }),
    });
    result.current.mutate({ roomId: "!r:server", txnId: "chat-1" });
    await waitFor(() => {
      expect(resendMessage).toHaveBeenCalledWith("!r:server", "chat-1");
    });
  });
});

describe("useCancelMessage", () => {
  it("calls dataLayer.cancelMessage with the room id and txn id", async () => {
    const cancelMessage = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useCancelMessage(), {
      wrapper: wrapper({ cancelMessage }),
    });
    result.current.mutate({ roomId: "!r:server", txnId: "chat-1" });
    await waitFor(() => {
      expect(cancelMessage).toHaveBeenCalledWith("!r:server", "chat-1");
    });
  });
});
