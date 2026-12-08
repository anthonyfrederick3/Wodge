import { describe, it, expect, vi, afterEach } from "vitest";
import { createQuietSdkLogger } from "./quiet-sdk-logger";

describe("createQuietSdkLogger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drops trace/debug/info calls (the SDK's noisy levels)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logger = createQuietSdkLogger();

    logger.trace("trace msg");
    logger.debug("debug msg");
    logger.info("info msg");

    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("forwards warn to console.warn with an [matrix-js-sdk] tag", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const logger = createQuietSdkLogger();

    logger.warn("oh no", { reason: "x" });

    expect(warn).toHaveBeenCalledWith("[matrix-js-sdk]", "oh no", { reason: "x" });
  });

  it("drops the SDK's benign default-push-rule warnings", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const logger = createQuietSdkLogger();

    logger.warn("Adding default global override push rule .m.rule.master");
    expect(warn).not.toHaveBeenCalled();

    // A genuine warning still gets through.
    logger.warn("something real");
    expect(warn).toHaveBeenCalledWith("[matrix-js-sdk]", "something real");
  });

  it("forwards error to console.error with the same tag", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logger = createQuietSdkLogger();

    logger.error("bad", { code: 500 });

    expect(error).toHaveBeenCalledWith("[matrix-js-sdk]", "bad", { code: 500 });
  });

  it("getChild returns a logger with the same quiet level (warn/error pass-through)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const logger = createQuietSdkLogger();
    const child = logger.getChild("sync");

    child.info("ignored");
    child.warn("relayed");

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[matrix-js-sdk]", "relayed");
  });
});
