import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { SendContentDTO } from "@chat/contracts/dtos/timeline";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useEditMessage } from "./useEditMessage";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useEditMessage", () => {
  it("calls dataLayer.editMessage with the event id and content", async () => {
    const editMessage = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useEditMessage(), { wrapper: wrapper({ editMessage }) });
    const content: SendContentDTO = { kind: "text", plain: "new" };
    result.current.mutate({ roomId: "!r:server", eventId: "$e", content });
    await waitFor(() => {
      expect(editMessage).toHaveBeenCalledWith("!r:server", "$e", content);
    });
  });
});
