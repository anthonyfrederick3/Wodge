import {
  EventShieldColour,
  EventShieldReason,
  type EventEncryptionInfo,
} from "matrix-js-sdk/lib/crypto-api";
import type { EventShieldDTO } from "@chat/contracts/dtos/timeline";

// Authenticity-shield mapping extracted from WebDataLayer (god-file split):
// the SDK EncryptionInfo → contract EventShieldDTO translation used by the
// timeline's attachShields.

/** SDK shield-reason → the contract's stable code. Deprecated/unused reasons
 * (MISMATCHED_SENDER_KEY, SENT_IN_CLEAR) and anything unrecognized map to
 * "unknown" — still shielded, just without specific copy. */
export const SHIELD_CODES: Partial<Record<EventShieldReason, EventShieldDTO["code"]>> = {
  [EventShieldReason.UNVERIFIED_IDENTITY]: "unverified_identity",
  [EventShieldReason.UNSIGNED_DEVICE]: "unsigned_device",
  [EventShieldReason.UNKNOWN_DEVICE]: "unknown_device",
  [EventShieldReason.AUTHENTICITY_NOT_GUARANTEED]: "authenticity_not_guaranteed",
  [EventShieldReason.VERIFICATION_VIOLATION]: "verification_violation",
  [EventShieldReason.MISMATCHED_SENDER]: "mismatched_sender",
};

/** The DTO shield for an event's EncryptionInfo, or undefined for no warning. */
export function shieldFromEncryptionInfo(info: unknown): EventShieldDTO | undefined {
  const typed = info as EventEncryptionInfo | null;
  if (!typed || typed.shieldColour === EventShieldColour.NONE) return undefined;
  return {
    colour: typed.shieldColour === EventShieldColour.RED ? "red" : "grey",
    code: (typed.shieldReason !== null ? SHIELD_CODES[typed.shieldReason] : undefined) ?? "unknown",
  };
}
