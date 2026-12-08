import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import type { RuntimeConfig } from "./config";
import { DEFAULT_CONFIG } from "./config";
import { useRuntimeConfig } from "./config-context";
import { ConfigProvider } from "./config-provider";

function wrap(config: RuntimeConfig) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <ConfigProvider config={config}>{children}</ConfigProvider>;
  };
}

describe("ConfigProvider + useRuntimeConfig", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("makes the provided config available to consumers", () => {
    const { result } = renderHook(() => useRuntimeConfig(), { wrapper: wrap(DEFAULT_CONFIG) });
    expect(result.current).toBe(DEFAULT_CONFIG);
  });

  it("supports a deployment-specific config", () => {
    const managed: RuntimeConfig = {
      homeserver: { defaultUrl: "https://chat.agency.gov", pinned: true },
      branding: { appName: "Agency Chat" },
      features: { allowPasswordLogin: true, allowSso: true },
      boards: DEFAULT_CONFIG.boards,
      boardServiceUserId: null,
      designServiceUserId: null,
      forgeOrigin: null,
      workspaceOrigin: null,
      workspaceServiceUserId: null,
    };
    const { result } = renderHook(() => useRuntimeConfig(), { wrapper: wrap(managed) });
    expect(result.current).toEqual(managed);
  });

  it("throws a clear error when used outside any provider", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => renderHook(() => useRuntimeConfig())).toThrow(
      /useRuntimeConfig called outside of a <ConfigProvider>/,
    );
  });
});
