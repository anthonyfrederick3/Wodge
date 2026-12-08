import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { AppErrorCode } from "@chat/contracts/dtos/errors";
import { DataLayerError } from "../errors";

/**
 * The reusable IPC call boundary for the Tauri data layer — EVERY contract
 * method that has a Rust command goes through `invoke`, and every not-yet-wired
 * one goes through `unsupported`. Centralizing both here means error mapping and
 * the "not implemented" message live in exactly one place.
 */

// Single source of truth: a Record keyed by `AppErrorCode` is exhaustiveness-checked
// by the compiler, so adding or removing a code in the union breaks the build HERE
// until this matches (a plain `Set<AppErrorCode>([...])` would silently accept a
// stale subset). The runtime Set is derived from its keys.
const ERROR_CODE_PRESENCE: Record<AppErrorCode, true> = {
  NotAuthenticated: true,
  NotFound: true,
  Forbidden: true,
  RateLimited: true,
  NetworkError: true,
  Timeout: true,
  Conflict: true,
  ServerError: true,
  Unsupported: true,
  StorageFull: true,
  InvalidInput: true,
  DecryptionFailed: true,
  KeyRestoreNeeded: true,
};
/** Valid `AppErrorCode`s, so a bad/foreign `code` from Rust degrades to ServerError. */
const ERROR_CODES: ReadonlySet<string> = new Set(Object.keys(ERROR_CODE_PRESENCE));

/** The shape a Rust `#[tauri::command]` serializes its error as (our `AppError`). */
interface WireError {
  code: string;
  message: string;
  recoverable?: boolean;
  context?: Record<string, unknown>;
}

function isWireError(raw: unknown): raw is WireError {
  return (
    typeof raw === "object" &&
    raw !== null &&
    "code" in raw &&
    "message" in raw &&
    typeof (raw as { message: unknown }).message === "string"
  );
}

/** Map a rejected Tauri command back into a `DataLayerError` the UI dispatches on. */
function toDataLayerError(raw: unknown): DataLayerError {
  if (isWireError(raw)) {
    const code: AppErrorCode = ERROR_CODES.has(raw.code)
      ? (raw.code as AppErrorCode)
      : "ServerError";
    // Build options conditionally — `exactOptionalPropertyTypes` forbids passing
    // `context: undefined` explicitly.
    const options: { recoverable: boolean; context?: Record<string, unknown> } = {
      recoverable: raw.recoverable ?? false,
    };
    if (raw.context !== undefined) options.context = raw.context;
    return DataLayerError.of(code, raw.message, options);
  }
  // A panic / non-structured error (e.g. a serialization failure) — never leak
  // the raw value shape to the UI; present a generic server error.
  return DataLayerError.of("ServerError", typeof raw === "string" ? raw : "Native bridge error");
}

/**
 * Call a Rust `#[tauri::command]` and unwrap its result, translating a rejection
 * into a `DataLayerError`. The Rust side returns `Result<T, AppError>`, so a
 * resolved value is already the DTO `T`.
 */
export async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await tauriInvoke<T>(command, args);
  } catch (raw) {
    throw toDataLayerError(raw);
  }
}

/**
 * For contract methods whose Rust command isn't wired yet. Returns a REJECTED
 * promise rather than throwing synchronously, so a caller gets a normal `Promise`
 * rejection (a synchronous throw would escape `.method().catch(...)`). `Promise<never>`
 * is assignable to any method's `Promise<T>` return. (`capabilities()` is synchronous,
 * so it returns a real value instead of calling this.)
 */
export function unsupported(method: string): Promise<never> {
  return Promise.reject(
    DataLayerError.of("Unsupported", `${method} is not yet implemented in the Tauri data layer`),
  );
}
