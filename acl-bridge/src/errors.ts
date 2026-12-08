/**
 * Why a check failed, as a value rather than a message.
 *
 * The distinction between "the homeserver said no" and "the homeserver did not
 * answer" has to survive being thrown across module boundaries, because the
 * caller's decision differs: a denial is cacheable and final, an outage is
 * neither. Matching on `error.message` would make that a string-comparison
 * problem, and the first reworded message would silently start caching outages
 * as denials.
 */
export type AclErrorCode =
  /** Credentials are missing or rejected — Matrix answers 401. Final. */
  | "invalid-token"
  /** The homeserver did not answer: 429, 5xx, network. Retryable, never cached. */
  | "unavailable"
  /** A response arrived but did not carry what the endpoint promises. */
  | "malformed-response";

export class AclError extends Error {
  readonly code: AclErrorCode;
  /** HTTP status when one was received, for logging and retry decisions. */
  readonly status?: number;

  constructor(code: AclErrorCode, message: string, status?: number) {
    super(message);
    this.name = "AclError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/** True when the failure means "ask again later", not "you may not". */
export const isUnavailable = (error: unknown): boolean =>
  error instanceof AclError && error.code === "unavailable";
