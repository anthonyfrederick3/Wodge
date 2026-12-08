import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { MemberDTO, PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { useBannedMembers, useMembers, usePowerLevels } from "./useMembers";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>{children}</DataLayerProvider>
    </QueryClientProvider>
  );
}

const ALICE: MemberDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  powerLevel: 100,
  role: "admin",
  presence: "online",
};

const POWER: PowerLevelsDTO = {
  defaultUserLevel: 0,
  events: {},
  users: { "@alice:agency.gov": 100 },
  redact: 50,
  invite: 0,
  stateDefault: 50,
  ownLevel: 100,
};

describe("useMembers", () => {
  it("returns the listMembers page items", async () => {
    const listMembers = vi.fn().mockResolvedValue({ items: [ALICE] });
    const { result } = renderHook(() => useMembers("!r:agency.gov"), {
      wrapper: wrapper({ listMembers }),
    });
    await waitFor(() => {
      expect(result.current.data).toEqual([ALICE]);
    });
    expect(listMembers).toHaveBeenCalledWith("!r:agency.gov", null, 500);
  });

  it("is disabled (no fetch) when roomId is null", () => {
    const listMembers = vi.fn();
    const { result } = renderHook(() => useMembers(null), {
      wrapper: wrapper({ listMembers }),
    });
    expect(listMembers).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe("idle");
  });
});

describe("useBannedMembers", () => {
  it("returns the listBannedMembers page items", async () => {
    const listBannedMembers = vi.fn().mockResolvedValue({ items: [ALICE] });
    const { result } = renderHook(() => useBannedMembers("!r:agency.gov"), {
      wrapper: wrapper({ listBannedMembers }),
    });
    await waitFor(() => {
      expect(result.current.data).toEqual([ALICE]);
    });
    expect(listBannedMembers).toHaveBeenCalledWith("!r:agency.gov", null, 500);
  });

  it("is disabled (no fetch) when roomId is null", () => {
    const listBannedMembers = vi.fn();
    const { result } = renderHook(() => useBannedMembers(null), {
      wrapper: wrapper({ listBannedMembers }),
    });
    expect(listBannedMembers).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe("idle");
  });
});

describe("usePowerLevels", () => {
  it("returns the room power levels", async () => {
    const getPowerLevels = vi.fn().mockResolvedValue(POWER);
    const { result } = renderHook(() => usePowerLevels("!r:agency.gov"), {
      wrapper: wrapper({ getPowerLevels }),
    });
    await waitFor(() => {
      expect(result.current.data).toEqual(POWER);
    });
    expect(getPowerLevels).toHaveBeenCalledWith("!r:agency.gov");
  });

  it("is disabled (no fetch) when roomId is null", () => {
    const getPowerLevels = vi.fn();
    const { result } = renderHook(() => usePowerLevels(null), {
      wrapper: wrapper({ getPowerLevels }),
    });
    expect(getPowerLevels).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe("idle");
  });
});
