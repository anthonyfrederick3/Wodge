import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createCaptureSink, createLogger } from "./log";
import { useLogger } from "./log-context";
import { LoggerProvider } from "./log-provider";

describe("LoggerProvider + useLogger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("makes the provided logger available to consumers", () => {
    const capture = createCaptureSink();
    const logger = createLogger({ sinks: [capture] });
    function Wrapper({ children }: { children: ReactNode }) {
      return <LoggerProvider logger={logger}>{children}</LoggerProvider>;
    }
    const { result } = renderHook(() => useLogger(), { wrapper: Wrapper });
    expect(result.current).toBe(logger);
  });

  it("emitted entries reach the configured sink", () => {
    const capture = createCaptureSink();
    const logger = createLogger({ sinks: [capture] });
    function Wrapper({ children }: { children: ReactNode }) {
      return <LoggerProvider logger={logger}>{children}</LoggerProvider>;
    }
    const { result } = renderHook(() => useLogger(), { wrapper: Wrapper });
    result.current.info({ event: "x", module: "test" }, "hi");
    expect(capture.entries).toHaveLength(1);
    expect(capture.entries[0]?.message).toBe("hi");
  });

  it("throws a clear error when used outside any provider", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => renderHook(() => useLogger())).toThrow(
      /useLogger called outside of a <LoggerProvider>/,
    );
  });
});
