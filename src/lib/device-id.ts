import { localpartOf } from "./matrix-ids";

/**
 * Persist the (public, non-secret) Matrix `device_id` per (server, user) so a
 * re-login after reload can REUSE the same device — keeping the on-device crypto
 * store (keyed by device id) usable and avoiding a recovery-code prompt every
 * reload. IL-4-clean: the device id is not a credential (it's already in the
 * server's device list) and the access token is still never persisted, so reload
 * still re-authenticates — only the device identity is remembered.
 *
 * Backed by localStorage, feature-detected and fully graceful: if it's absent or
 * throws (private mode, disabled), reads return null and writes are no-ops, so the
 * app simply falls back to a fresh device_id per login (today's behavior).
 *
 * Keyed by (server, user localpart) so it survives the username being entered with
 * or without the `@localpart:domain` decoration.
 */
const KEY_PREFIX = "chat:device-id:";

function storage(): Storage | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    // Accessing localStorage can throw (e.g. sandboxed iframe, disabled storage).
    return null;
  }
}

function keyFor(server: string, user: string): string {
  // Percent-encode each component so the ":" separator is unambiguous, and the key
  // stays printable (no control-character separators).
  return `${KEY_PREFIX}${encodeURIComponent(server)}:${encodeURIComponent(localpartOf(user))}`;
}

/** The remembered device_id for this (server, user), or null if none / unavailable. */
export function readPersistedDeviceId(server: string, user: string): string | null {
  try {
    return storage()?.getItem(keyFor(server, user)) ?? null;
  } catch {
    return null;
  }
}

/** Remember the device_id for this (server, user). No-op if storage is unavailable. */
export function writePersistedDeviceId(server: string, user: string, deviceId: string): void {
  try {
    storage()?.setItem(keyFor(server, user), deviceId);
  } catch {
    // Quota / disabled storage — fall back to a fresh device next time.
  }
}

/** Forget the device_id for this (server, user) — e.g. on sign-out. */
export function clearPersistedDeviceId(server: string, user: string): void {
  try {
    storage()?.removeItem(keyFor(server, user));
  } catch {
    // Ignore — nothing else to do.
  }
}
