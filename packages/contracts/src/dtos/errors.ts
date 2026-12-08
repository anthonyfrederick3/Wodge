/**
 * Discriminator codes used by error-presentation, retry-policy, and observability
 * layers. Adding or removing a code is a cross-cutting change reviewed at the
 * boundary; both data layers and the UI must agree.
 */
export type AppErrorCode =
  | "NotAuthenticated"
  | "NotFound"
  | "Forbidden"
  | "RateLimited"
  | "NetworkError"
  | "Timeout"
  | "Conflict"
  | "ServerError"
  | "Unsupported"
  | "StorageFull"
  | "InvalidInput"
  | "DecryptionFailed"
  | "KeyRestoreNeeded";

/**
 * Structured error contract crossing the MatrixDataLayer boundary.
 *
 * UI code dispatches on `code`, never on `message`. `message` is a
 * human-readable string suitable for display; presentation rules live in
 * `lib/error-presentation.ts`.
 */
export interface AppError {
  code: AppErrorCode;
  message: string;
  recoverable: boolean;
  context?: Record<string, unknown>;
}
