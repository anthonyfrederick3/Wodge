import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Suspense } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createCaptureSink, createLogger } from "../lib/log";
import { useDataLayer } from "./data-layer-context";
import {
  BootErrorBoundary,
  BootErrorState,
  BootShell,
  DataLayerBoot,
  DataLayerSuspense,
} from "./data-layer-boot";
import { InMemoryDataLayer } from "./in-memory-data-layer";

/**
 * React 19's `use()` reads a thenable's `status` and `value` synchronously
 * when those fields are present, skipping the suspend-then-resume dance.
 * Frameworks like Next.js attach these in their request lifecycle; our
 * tests construct fresh Promises, so we attach them manually for
 * pre-resolved promises in tests. Matches React's documented "tracked
 * thenable" shape.
 */
function preResolved<T>(value: T): Promise<T> {
  const promise = Promise.resolve(value) as Promise<T> & { status: string; value: T };
  promise.status = "fulfilled";
  promise.value = value;
  return promise;
}

function preRejected<T>(reason: Error): Promise<T> {
  const promise = Promise.reject(reason) as Promise<T> & { status: string; reason: Error };
  promise.status = "rejected";
  promise.reason = reason;
  // Suppress unhandled-rejection warnings in jsdom.
  promise.catch(() => undefined);
  return promise;
}

function Probe() {
  const dataLayer = useDataLayer();
  const caps = dataLayer.capabilities();
  return <span data-testid="caps">{caps.tantivySearch ? "yes" : "no"}</span>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("BootShell", () => {
  it("renders a polite loading indicator", () => {
    render(<BootShell />);
    expect(screen.getByText(/loading/i)).toHaveAttribute("aria-live", "polite");
  });
});

describe("BootErrorState", () => {
  it("renders an alert region with the error message and a reload button", async () => {
    const user = userEvent.setup();
    const onReload = vi.fn();
    render(<BootErrorState error={new Error("dial tone missing")} onReload={onReload} />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(/dial tone missing/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /reload/i }));
    expect(onReload).toHaveBeenCalledOnce();
  });
});

describe("DataLayerBoot", () => {
  it("provides the resolved layer through DataLayerProvider", () => {
    const dataLayer: MatrixDataLayer = new InMemoryDataLayer();
    const promise = preResolved(dataLayer);

    render(
      <Suspense fallback={<span data-testid="fallback">loading</span>}>
        <DataLayerBoot promise={promise}>
          <Probe />
        </DataLayerBoot>
      </Suspense>,
    );

    expect(screen.getByTestId("caps")).toBeInTheDocument();
    expect(screen.queryByTestId("fallback")).toBeNull();
  });
});

describe("DataLayerSuspense", () => {
  it("renders the children when the promise resolves", () => {
    const promise = preResolved(new InMemoryDataLayer() as MatrixDataLayer);
    render(
      <DataLayerSuspense promise={promise}>
        <Probe />
      </DataLayerSuspense>,
    );
    expect(screen.getByTestId("caps")).toBeInTheDocument();
  });

  it("renders the BootErrorState when the promise rejects, and logs the failure", () => {
    // The error boundary catches the rejection; React still logs the error
    // to console.error by design — silence it so the test output stays clean.
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const capture = createCaptureSink();
    const logger = createLogger({ sinks: [capture] });
    const onBootError = vi.fn();
    const promise = preRejected<MatrixDataLayer>(new Error("chunk load blocked"));

    render(
      <DataLayerSuspense promise={promise} logger={logger} onBootError={onBootError}>
        <Probe />
      </DataLayerSuspense>,
    );

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(/chunk load blocked/)).toBeInTheDocument();
    expect(screen.queryByTestId("caps")).toBeNull();

    const failureEntry = capture.entries.find((e) => e.message.includes("chunk load blocked"));
    expect(failureEntry?.level).toBe("error");
    expect(failureEntry?.payload).toMatchObject({
      event: "boot.failed",
      module: "data/data-layer-boot",
    });
  });
});

describe("BootErrorBoundary", () => {
  it("renders children normally when no error", () => {
    render(
      <BootErrorBoundary>
        <span data-testid="ok">ok</span>
      </BootErrorBoundary>,
    );
    expect(screen.getByTestId("ok")).toBeInTheDocument();
  });

  it("calls the provided onReload override when the user clicks reload", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onReload = vi.fn();
    const user = userEvent.setup();

    function Boom(): never {
      throw new Error("synchronous boom");
    }
    render(
      <BootErrorBoundary onReload={onReload}>
        <Boom />
      </BootErrorBoundary>,
    );

    await user.click(screen.getByRole("button", { name: /reload/i }));
    expect(onReload).toHaveBeenCalledOnce();
  });
});
