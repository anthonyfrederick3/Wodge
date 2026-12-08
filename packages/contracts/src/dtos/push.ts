import type { AppError } from "./errors";

/**
 * The transport the active data layer uses to receive push notifications.
 * Acquired internally by the data layer; the UI never sees a push token.
 */
export type PlatformDTO = "ios" | "android" | "web";

/**
 * Returned from `enablePush()` and `pushStatus()`. The data layer reports the
 * effective transport, whether the user has granted permission (and the
 * homeserver has accepted the registration), and the last error, if any.
 */
export interface PushStatusDTO {
  enabled: boolean;
  platform: PlatformDTO;
  /** Unix milliseconds; absent if never successfully registered. */
  lastRegisteredAt?: number;
  lastError?: AppError;
}
