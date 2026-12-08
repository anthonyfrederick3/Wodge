import { useSyncExternalStore } from "react";

/**
 * How long the exit transition (fade + slide-right) runs before a dismissed
 * toast is actually removed from the store. Dismissal is a two-phase commit:
 * `dismissToast` marks the toast exiting, and this timer removes it once the
 * transition has had time to play (design dossier, demo 08).
 */
export const TOAST_EXIT_MS = 180;

/** A transient notification surfaced to the user (mostly mutation errors). */
export interface Toast {
  id: number;
  message: string;
  kind: "error" | "info";
  /** Set when dismissal is pending — the exit transition plays before removal. */
  exiting?: boolean;
}

/**
 * Module-level toast store. Vanilla (not React) so non-component code — notably
 * the QueryClient's MutationCache.onError — can push toasts without a hook.
 * Components read it through `useToasts` (useSyncExternalStore).
 */
let toasts: Toast[] = [];
const listeners = new Set<() => void>();
let nextId = 1;
/** Removal timers for toasts in their exit transition, so resets can cancel them. */
const exitTimers = new Map<number, number>();

function emit(): void {
  for (const l of listeners) l();
}

/** Push a toast; returns its id (so callers can dismiss it early). */
export function pushToast(message: string, kind: Toast["kind"] = "error"): number {
  const id = nextId++;
  toasts = [...toasts, { id, message, kind }];
  emit();
  return id;
}

/**
 * Dismiss a toast: mark it exit-pending and emit immediately (so the UI can
 * play the exit transition), then remove it after TOAST_EXIT_MS. Idempotent —
 * a second call while the toast is already exiting is a no-op, and dismissing
 * an unknown id is a no-op.
 */
export function dismissToast(id: number): void {
  const toast = toasts.find((t) => t.id === id);
  if (!toast || toast.exiting) return;
  toasts = toasts.map((t) => (t.id === id ? { ...t, exiting: true } : t));
  emit();
  exitTimers.set(
    id,
    window.setTimeout(() => {
      exitTimers.delete(id);
      toasts = toasts.filter((t) => t.id !== id);
      emit();
    }, TOAST_EXIT_MS),
  );
}

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getToasts(): Toast[] {
  return toasts;
}

/** Test helper: clear all toasts (and pending exit timers) between cases. */
export function resetToasts(): void {
  for (const timer of exitTimers.values()) window.clearTimeout(timer);
  exitTimers.clear();
  toasts = [];
  emit();
}

/** Subscribe to the toast list. The reference is stable between changes. */
export function useToasts(): Toast[] {
  return useSyncExternalStore(subscribeToasts, getToasts, getToasts);
}
