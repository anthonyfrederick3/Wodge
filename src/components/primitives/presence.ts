import type { PresenceStatus } from "@chat/contracts/dtos/admin";

/** Tailwind background class for each presence state's status dot. */
export const PRESENCE_DOT: Record<PresenceStatus, string> = {
  online: "bg-presence-online",
  unavailable: "bg-presence-unavailable",
  offline: "bg-presence-offline",
};

/** Human-readable label for each presence state (also the dot's a11y label). */
export const PRESENCE_LABEL: Record<PresenceStatus, string> = {
  online: "Online",
  unavailable: "Away",
  offline: "Offline",
};
