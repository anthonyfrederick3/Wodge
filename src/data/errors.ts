import type { AppError, AppErrorCode } from "@chat/contracts/dtos/errors";

/**
 * Throwable wrapper around the `AppError` contract DTO.
 *
 * The contract DTO is a plain interface so it serializes cleanly across the
 * Tauri IPC boundary and into audit logs. JavaScript needs an `Error`
 * subclass to throw — this class is that subclass.
 *
 * Consumers (hooks, error boundaries, the central error-presentation switch)
 * dispatch on `code`, never on `message`.
 */
export class DataLayerError extends Error {
  readonly code: AppErrorCode;
  readonly recoverable: boolean;
  readonly context?: Record<string, unknown>;

  constructor(error: AppError) {
    super(error.message);
    this.name = "DataLayerError";
    this.code = error.code;
    this.recoverable = error.recoverable;
    if (error.context !== undefined) {
      this.context = error.context;
    }
  }

  /**
   * Convert this thrown error back into the plain `AppError` shape — useful
   * for serializing into audit log entries and for tests that assert on the
   * contract shape.
   */
  toAppError(): AppError {
    const result: AppError = {
      code: this.code,
      message: this.message,
      recoverable: this.recoverable,
    };
    if (this.context !== undefined) {
      result.context = this.context;
    }
    return result;
  }

  /**
   * Type guard for catch blocks. `instanceof` works across module realms
   * here since the data layer and UI live in the same realm, but a narrow
   * predicate is more ergonomic at call sites.
   */
  static is(value: unknown): value is DataLayerError {
    return value instanceof DataLayerError;
  }

  /**
   * Convenience constructor for common cases. `recoverable` defaults to
   * `false`; pass `true` for transient codes like `NetworkError`.
   */
  static of(
    code: AppErrorCode,
    message: string,
    options: { recoverable?: boolean; context?: Record<string, unknown> } = {},
  ): DataLayerError {
    const error: AppError = {
      code,
      message,
      recoverable: options.recoverable ?? false,
    };
    if (options.context !== undefined) {
      error.context = options.context;
    }
    return new DataLayerError(error);
  }
}
