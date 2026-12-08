// The errors a client can throw. Every implementation throws these, so the UI
// handles them the same way whatever is behind the contract.

import type { DeviceInfo, Item } from './contract';

export class ApiError extends Error {
  constructor(
    /** HTTP status, or 0 when the server could not be reached. */
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CryptoError';
  }
}

export class VersionConflict extends Error {
  constructor(readonly theirs: Item | null) {
    super('This item was changed somewhere else while you were editing it.');
    this.name = 'VersionConflict';
  }
}

/** Thrown when the account already has as many browsers as the server allows. */
export class TooManyDevices extends Error {
  constructor(
    readonly devices: DeviceInfo[],
    /** Remove one of them and finish signing in. */
    readonly retry: (removeId: string) => Promise<void>,
  ) {
    super('This account is already open in the maximum number of browsers.');
    this.name = 'TooManyDevices';
  }
}

/** A sentence a person can act on, for any error this app can produce. */
export function explain(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case 'offline':
        return 'Cannot reach the server. Check your connection and try again.';
      case 'sealed':
        return 'The server is sealed. An operator has to unseal it before anything can be read.';
      case 'unauthorized':
        return 'You are signed out. Sign in again to continue.';
      case 'rate_limited':
        return 'Too many attempts. Wait a minute and try again.';
      case 'too_large':
        return 'That is larger than the server accepts.';
      case 'username_taken':
        return 'That username is taken. Choose another.';
      case 'not_found':
        return 'That no longer exists.';
      default:
        return e.message;
    }
  }
  if (e instanceof Error) return e.message;
  return String(e);
}
