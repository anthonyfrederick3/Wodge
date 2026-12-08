import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useSetPowerLevel, useKickMember, useBanMember, useUnbanMember } from "./useModeration";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

describe("useSetPowerLevel", () => {
  it("calls dataLayer.setPowerLevel with room, user, and level", async () => {
    const setPowerLevel = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useSetPowerLevel(), {
      wrapper: wrapper({ setPowerLevel }),
    });
    result.current.mutate({ roomId: "!r:s", userId: "@bob:s", level: 50 });
    await waitFor(() => {
      expect(setPowerLevel).toHaveBeenCalledWith("!r:s", "@bob:s", 50);
    });
  });
});

describe("useKickMember", () => {
  it("calls dataLayer.kickMember with room, user, and reason", async () => {
    const kickMember = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useKickMember(), { wrapper: wrapper({ kickMember }) });
    result.current.mutate({ roomId: "!r:s", userId: "@bob:s", reason: "spam" });
    await waitFor(() => {
      expect(kickMember).toHaveBeenCalledWith("!r:s", "@bob:s", "spam");
    });
  });
});

describe("useBanMember", () => {
  it("calls dataLayer.banMember with room, user, and reason", async () => {
    const banMember = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useBanMember(), { wrapper: wrapper({ banMember }) });
    result.current.mutate({ roomId: "!r:s", userId: "@bob:s", reason: null });
    await waitFor(() => {
      expect(banMember).toHaveBeenCalledWith("!r:s", "@bob:s", null);
    });
  });
});

describe("useUnbanMember", () => {
  it("calls dataLayer.unbanMember with room and user", async () => {
    const unbanMember = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useUnbanMember(), { wrapper: wrapper({ unbanMember }) });
    result.current.mutate({ roomId: "!r:s", userId: "@bob:s" });
    await waitFor(() => {
      expect(unbanMember).toHaveBeenCalledWith("!r:s", "@bob:s");
    });
  });
});
