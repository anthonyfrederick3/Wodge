import { describe, it, expect } from "vitest";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { ConfigProvider } from "./config-provider";
import { DEFAULT_CONFIG, parseRuntimeConfig, type RuntimeConfig } from "./config";
import { useAddon } from "./use-addons";

const wrap =
  (config: RuntimeConfig = DEFAULT_CONFIG) =>
  ({ children }: { children: ReactNode }) => (
    <ConfigProvider config={config}>{children}</ConfigProvider>
  );

describe("useAddon", () => {
  it("returns the per-id state from config", () => {
    const { result } = renderHook(() => useAddon("forge"), {
      wrapper: wrap(parseRuntimeConfig({ forgeOrigin: "https://forge.example" })),
    });
    expect(result.current.enabled).toBe(true);
    if (result.current.enabled) expect(result.current.wiring.origin).toBe("https://forge.example");
  });

  it("reports a tier off when unwired", () => {
    const { result } = renderHook(() => useAddon("workspace"), { wrapper: wrap() });
    expect(result.current.enabled).toBe(false);
  });
});
