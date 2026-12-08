import { useMutation } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";

/**
 * Set the signed-in user's profile avatar by uploading an image. No optimistic
 * patch — the data layer emits `session.state` and the central router refreshes
 * the cached session. Failures render inline, so the global toast is suppressed.
 */
export function useSetProfileAvatar() {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: (image: Blob): Promise<void> => dataLayer.setProfileAvatar(image),
  });
}

/**
 * Set the signed-in user's display name. Like the avatar: no optimistic patch — the
 * data layer emits `session.state` and the central router refreshes the cached session.
 * Failures render inline, so the global toast is suppressed.
 */
export function useSetDisplayName() {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: (name: string): Promise<void> => dataLayer.setDisplayName(name),
  });
}
