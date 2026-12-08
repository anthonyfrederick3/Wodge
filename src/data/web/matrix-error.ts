/**
 * One place to read the bits of a `matrix-js-sdk` `MatrixError` that our error
 * classification cares about (`httpStatus`, `errcode`). Several paths — join /
 * leave translation, dead-invite detection, send-retry — used to hand-roll the
 * same `{ httpStatus, errcode }` checks; centralizing them keeps the
 * classification from drifting apart (a real source of subtle bugs).
 */
interface MatrixErrorShape {
  httpStatus?: number;
  errcode?: string;
}

/** The HTTP status of a MatrixError-shaped failure, if present. */
export function matrixHttpStatus(err: unknown): number | undefined {
  return (err as MatrixErrorShape | null | undefined)?.httpStatus;
}

/** The Matrix `errcode` of a MatrixError-shaped failure, if present. */
export function matrixErrcode(err: unknown): string | undefined {
  return (err as MatrixErrorShape | null | undefined)?.errcode;
}

/** 404 / `M_NOT_FOUND` — the room or resource is gone server-side. */
export function isNotFoundError(err: unknown): boolean {
  return matrixHttpStatus(err) === 404 || matrixErrcode(err) === "M_NOT_FOUND";
}

/** 403 / `M_FORBIDDEN` — the server refused for permission reasons. */
export function isForbiddenError(err: unknown): boolean {
  return matrixHttpStatus(err) === 403 || matrixErrcode(err) === "M_FORBIDDEN";
}
