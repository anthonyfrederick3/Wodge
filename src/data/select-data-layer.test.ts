import { describe, it, expect, vi, afterEach } from "vitest";
import { createCaptureSink, createLogger } from "../lib/log";
import { createQueryClient } from "../lib/query";
import { selectDataLayer } from "./select-data-layer";
import { WebDataLayer } from "./web/WebDataLayer";

describe("selectDataLayer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("dynamically imports WebDataLayer and returns an instance", async () => {
    const queryClient = createQueryClient();
    const logger = createLogger({ sinks: [createCaptureSink()] });
    const dataLayer = await selectDataLayer({ queryClient, logger });
    expect(dataLayer).toBeInstanceOf(WebDataLayer);
  });

  it("installs the central event router by subscribing to session.state", async () => {
    const queryClient = createQueryClient();
    const logger = createLogger({ sinks: [createCaptureSink()] });
    const subscribeSpy = vi.spyOn(WebDataLayer.prototype, "subscribe");

    await selectDataLayer({ queryClient, logger });

    expect(subscribeSpy).toHaveBeenCalledWith("session.state", expect.any(Function));
  });
});
