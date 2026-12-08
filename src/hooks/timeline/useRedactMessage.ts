import { useMutation } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";

interface RedactVars {
  roomId: string;
  eventId: string;
  reason: string | null;
}

/**
 * Redact (delete) a message. No optimistic cache patch — the SDK bridge emits
 * `timeline.redaction` and the central router invalidates the timeline page
 * (house style). The redacted bubble then renders as "Message deleted".
 */
export function useRedactMessage() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationKey: ["redact"],
    mutationFn: ({ roomId, eventId, reason }: RedactVars) =>
      dataLayer.redactMessage(roomId, eventId, reason),
  });
}

interface RedactEventVars {
  roomId: string;
  eventId: string;
  reason: string | null;
}

/**
 * Admin/moderator redaction of another user's message (by roomId + eventId).
 * Same no-optimistic flow as `useRedactMessage`: the bridge emits
 * `timeline.redaction` and the router refreshes the page.
 */
export function useRedactEvent() {
  const dataLayer = useDataLayer();
  return useMutation({
    mutationKey: ["redact"],
    mutationFn: ({ roomId, eventId, reason }: RedactEventVars) =>
      dataLayer.redactEvent(roomId, eventId, reason),
  });
}
