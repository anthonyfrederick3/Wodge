import { useSyncExternalStore } from "react";

/**
 * Privacy preferences — typing broadcast + private read receipts — backed by a
 * tiny module store (same pattern as useTheme): localStorage-persisted,
 * cross-tab via the `storage` event, jsdom-safe. The setters are exported
 * standalone (not just via the hook) so non-hook callers and tests can act on
 * the same store instance the components subscribe to.
 */

export interface PrivacySettings {
  /**
   * Publish `m.typing` notices while the composer has a draft. Default ON.
   * Off means "never send" — the user still SEES others' typing.
   */
  broadcastTyping: boolean;
  /**
   * Send read markers as `m.read.private` (only the sender sees exactly what
   * they've read) instead of public `m.read`. Default OFF.
   */
  privateReadReceipts: boolean;
}

const STORAGE_KEY = "chat:privacy";
const DEFAULTS: PrivacySettings = { broadcastTyping: true, privateReadReceipts: false };

let settings: PrivacySettings = DEFAULTS;
let snapshot: PrivacySettings = DEFAULTS;
let initialized = false;
const listeners = new Set<() => void>();

/** Stored value, field-validated; absent/corrupt/blocked storage → defaults. */
function readStored(): PrivacySettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null) {
        const p = parsed as Partial<Record<keyof PrivacySettings, unknown>>;
        return {
          broadcastTyping:
            typeof p.broadcastTyping === "boolean" ? p.broadcastTyping : DEFAULTS.broadcastTyping,
          privateReadReceipts:
            typeof p.privateReadReceipts === "boolean"
              ? p.privateReadReceipts
              : DEFAULTS.privateReadReceipts,
        };
      }
    }
  } catch {
    /* storage blocked or corrupt JSON — defaults */
  }
  return DEFAULTS;
}

function persist(): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* storage blocked — the in-memory value still applies for this session */
  }
}

function notify(): void {
  snapshot = settings;
  for (const listener of listeners) listener();
}

function init(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  settings = readStored();
  snapshot = settings;
  // Cross-tab sync: another tab's write lands as a `storage` event here (a
  // same-tab write doesn't fire it — that path goes through `update`).
  window.addEventListener("storage", (e) => {
    if (e.key !== null && e.key !== STORAGE_KEY) return;
    const next = readStored();
    if (
      next.broadcastTyping !== settings.broadcastTyping ||
      next.privateReadReceipts !== settings.privateReadReceipts
    ) {
      settings = next;
      notify();
    }
  });
}

function update(patch: Partial<PrivacySettings>): void {
  const next = { ...settings, ...patch };
  if (
    next.broadcastTyping === settings.broadcastTyping &&
    next.privateReadReceipts === settings.privateReadReceipts
  ) {
    return;
  }
  settings = next;
  if (typeof window !== "undefined") {
    init();
    persist();
  }
  notify();
}

function subscribe(listener: () => void): () => void {
  init();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): PrivacySettings {
  init();
  return snapshot;
}

/** Set the typing-broadcast preference (persisted, cross-tab). */
export function setBroadcastTyping(value: boolean): void {
  update({ broadcastTyping: value });
}

/** Set the private-read-receipts preference (persisted, cross-tab). */
export function setPrivateReadReceipts(value: boolean): void {
  update({ privateReadReceipts: value });
}

export function usePrivacySettings(): PrivacySettings & {
  setBroadcastTyping: (value: boolean) => void;
  setPrivateReadReceipts: (value: boolean) => void;
} {
  const current = useSyncExternalStore(subscribe, getSnapshot);
  return { ...current, setBroadcastTyping, setPrivateReadReceipts };
}
