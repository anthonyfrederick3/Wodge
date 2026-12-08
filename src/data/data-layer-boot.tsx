import { Component, type ReactNode, Suspense, use } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { Button } from "../components/primitives/Button";
import type { Logger } from "../lib/log";
import { DataLayerProvider } from "./data-layer-provider";

/**
 * Reads a `MatrixDataLayer` promise via React 19's `use()` so React
 * suspends until the promise resolves, then mounts the
 * `DataLayerProvider` with the resolved instance.
 *
 * The caller passes a **module-scoped** promise (constructed outside any
 * component) so it isn't recreated on each render — that would cause
 * React to suspend forever. The boot in `main.tsx` is the one place that
 * builds the promise.
 */
export function DataLayerBoot({
  promise,
  children,
}: {
  promise: Promise<MatrixDataLayer>;
  children: ReactNode;
}) {
  const dataLayer = use(promise);
  return <DataLayerProvider dataLayer={dataLayer}>{children}</DataLayerProvider>;
}

/**
 * Lightweight loading shell rendered while the data-layer chunk is in
 * flight. Centered with the design's surface/fg tokens so the transition
 * to the real app is visually quiet rather than a jarring layout shift.
 *
 * `aria-live="polite"` so a screen reader can announce the change without
 * stealing focus.
 */
export function BootShell() {
  return (
    <main className="flex min-h-full items-center justify-center">
      <p className="text-fg-muted" aria-live="polite">
        Loading…
      </p>
    </main>
  );
}

/**
 * Error UI rendered by `BootErrorBoundary` when the boot promise rejects
 * (dynamic import failed, network blocked the chunk, `new WebDataLayer()`
 * threw, etc.). Offers a reload affordance — the cached rejected promise
 * means we can't re-`use()` it; a full reload triggers a fresh import.
 */
export function BootErrorState({ error, onReload }: { error: Error; onReload: () => void }) {
  return (
    <main
      role="alert"
      className="mx-auto flex min-h-full max-w-md flex-col items-center justify-center gap-4 px-4 text-center"
    >
      <h1 className="text-2xl font-semibold tracking-tight">Couldn't start AstroNote</h1>
      <p className="text-sm text-fg-muted">
        Something went wrong loading the app. Refreshing usually fixes it.
      </p>
      <p className="text-xs text-fg-muted break-all">{error.message}</p>
      <Button variant="primary" onClick={onReload}>
        Reload
      </Button>
    </main>
  );
}

interface BootErrorBoundaryProps {
  children: ReactNode;
  logger?: Logger;
  /** Defaults to `() => location.reload()`. Overridable so tests stay deterministic. */
  onReload?: () => void;
}

interface BootErrorBoundaryState {
  error: Error | null;
}

/**
 * Catches errors thrown during the boot Suspense — both render-phase
 * throws (`new WebDataLayer()` failing, the data-layer promise rejecting)
 * and any error during the children's initial render. Shows a recoverable
 * error UI rather than letting the whole app whiteout.
 *
 * Implemented as a class component because React's documented error-
 * boundary API requires `getDerivedStateFromError` + `componentDidCatch`;
 * there is no hooks equivalent (yet).
 */
export class BootErrorBoundary extends Component<BootErrorBoundaryProps, BootErrorBoundaryState> {
  override state: BootErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BootErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error): void {
    this.props.logger?.error(
      { event: "boot.failed", module: "data/data-layer-boot" },
      error.message,
    );
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <BootErrorState error={this.state.error} onReload={this.props.onReload ?? defaultReload} />
      );
    }
    return this.props.children;
  }
}

function defaultReload(): void {
  if (typeof window !== "undefined") {
    window.location.reload();
  }
}

/**
 * Convenience wrapper that composes BootErrorBoundary + Suspense +
 * DataLayerBoot. Most callers use this rather than wiring the three
 * manually. Pass a `logger` so boot failures emit a structured log line.
 */
export function DataLayerSuspense({
  promise,
  logger,
  onBootError,
  children,
}: {
  promise: Promise<MatrixDataLayer>;
  logger?: Logger;
  /** Override of the default reload behavior (mostly for tests). */
  onBootError?: () => void;
  children: ReactNode;
}) {
  // Build the optional props object explicitly so undefined values don't
  // get passed (exactOptionalPropertyTypes rejects `undefined` for `?:`).
  const extras: Pick<BootErrorBoundaryProps, "logger" | "onReload"> = {};
  if (logger !== undefined) extras.logger = logger;
  if (onBootError !== undefined) extras.onReload = onBootError;

  return (
    <BootErrorBoundary {...extras}>
      <Suspense fallback={<BootShell />}>
        <DataLayerBoot promise={promise}>{children}</DataLayerBoot>
      </Suspense>
    </BootErrorBoundary>
  );
}
