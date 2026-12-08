import type { PresenceStatus } from "@chat/contracts/dtos/admin";
import { PRESENCE_DOT, PRESENCE_LABEL } from "./presence";

/**
 * A colored presence dot with an accessible label. Callers supply sizing,
 * positioning, and any border via `className` (e.g. an avatar-corner overlay).
 * Shared by the member list and the DM list so presence reads identically.
 */
export function PresenceDot({
  presence,
  className = "",
}: {
  presence: PresenceStatus;
  className?: string;
}) {
  return (
    <span
      role="img"
      aria-label={PRESENCE_LABEL[presence]}
      className={`rounded-full ${PRESENCE_DOT[presence]} ${className}`}
    />
  );
}
