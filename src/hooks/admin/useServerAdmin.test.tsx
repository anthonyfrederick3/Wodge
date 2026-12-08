import { describe, it, expect } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { createCaptureSink, createLogger } from "../../lib/log";
import { LoggerProvider } from "../../lib/log-provider";
import { createQueryClient } from "../../lib/query";
import { useSpaces } from "../spaces/useSpaces";
import { useDestroyRoom } from "./useServerAdmin";

const SESSION = {
  userId: "@admin:agency.gov",
  displayName: "Admin",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

describe("useDestroyRoom", () => {
  it("refreshes the SPACES list when the destroyed room is a space", async () => {
    // Destroying a space must not leave the rail/manage sidebar showing it —
    // and the Web layer can't rely on a room.removed sync event (a purge can
    // delete the very leave events sync would deliver), so the hook itself
    // invalidates the spaces family.
    const dataLayer = new InMemoryDataLayer({
      session: SESSION,
      serverAdmin: true,
      spaces: [{ id: "!ops:agency.gov", name: "Ops Space", childCount: 0 }],
      adminRooms: [
        {
          roomId: "!ops:agency.gov",
          name: "Ops Space",
          joinedMembers: 2,
          encrypted: false,
          isPublic: false,
          isSpace: true,
          creator: null,
        },
      ],
    });
    const queryClient = createQueryClient();
    const logger = createLogger({ sinks: [createCaptureSink()] });
    function Wrapper({ children }: { children: ReactNode }) {
      return (
        <QueryClientProvider client={queryClient}>
          <LoggerProvider logger={logger}>
            <DataLayerProvider dataLayer={dataLayer}>{children}</DataLayerProvider>
          </LoggerProvider>
        </QueryClientProvider>
      );
    }

    const spaces = renderHook(() => useSpaces(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(spaces.result.current.data?.items.map((s) => s.id)).toEqual(["!ops:agency.gov"]);
    });

    const destroy = renderHook(() => useDestroyRoom(), { wrapper: Wrapper });
    destroy.result.current.mutate("!ops:agency.gov");
    await waitFor(() => {
      expect(destroy.result.current.isSuccess).toBe(true);
    });

    // The spaces query refetches AND the mock's space is really gone.
    await waitFor(() => {
      expect(spaces.result.current.data?.items).toEqual([]);
    });
  });
});
