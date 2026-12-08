import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OwnDeviceDTO } from "@chat/contracts/dtos/auth";
import { useDataLayer } from "../../data/data-layer-context";
import type { DataLayerError } from "../../data/errors";
import { useLogger } from "../../lib/log-context";
import { QUERY_KEYS } from "../../lib/query";
import { useSession } from "../auth/useSession";

const MODULE = "hooks/encryption/useDevices";

/**
 * How often the mounted device list re-reads while the dialog is open. Fresh
 * enough that verifying a device elsewhere (restore on the other device) flips
 * its badge here without reopening; cheap — one /devices GET + local crypto
 * reads.
 */
const DEVICES_REFETCH_MS = 10_000;

/**
 * The user's own sessions (`listOwnDevices`), for the device-management /
 * verify surface (E2EE, M5 slice 6). Mount only while that surface is visible:
 * the query refetches on an interval so another device's verification shows up
 * live, which would be waste as a background cache.
 *
 * Keyed by the signed-in user (and disabled with no session): the query cache
 * survives a same-browser logout → login, and an account-agnostic key would
 * hand the previous user's device list (names, verdicts, last-seen IPs) to the
 * next one while the refetch is in flight.
 */
export function useOwnDevices(options: { enabled?: boolean } = {}) {
  const dataLayer = useDataLayer();
  const session = useSession();
  const userId = session.data?.userId;
  return useQuery<OwnDeviceDTO[], DataLayerError>({
    queryKey: QUERY_KEYS.devices(userId ?? ""),
    queryFn: () => dataLayer.listOwnDevices(),
    enabled: (options.enabled ?? true) && userId !== undefined,
    staleTime: 0,
    refetchInterval: DEVICES_REFETCH_MS,
  });
}

/**
 * Sign out ANOTHER of the user's sessions via `signOutDevice` (password-UIA
 * guarded). Refreshes the device list on success. A wrong password rejects
 * `InvalidInput` — expected + user-correctable, so it's logged at warn and the
 * shared toast is suppressed (the dialog shows the error inline).
 */
export function useSignOutDevice() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  return useMutation<undefined, DataLayerError, { deviceId: string; password: string }>({
    meta: { suppressErrorToast: true },
    mutationFn: async ({ deviceId, password }) => {
      logger.info(
        { event: "e2ee.device_signout.attempt", module: MODULE },
        "Own-device sign-out attempt",
      );
      await dataLayer.signOutDevice(deviceId, password);
      return undefined;
    },
    onSuccess: () => {
      logger.info(
        { event: "e2ee.device_signout.success", module: MODULE },
        "Own-device sign-out succeeded",
      );
      // Prefix-invalidate the per-user family (matches the spaceRooms pattern).
      void queryClient.invalidateQueries({ queryKey: ["devices"] });
    },
    onError: (error) => {
      logger.warn(
        { event: "e2ee.device_signout.failed", module: MODULE, code: error.code },
        "Own-device sign-out failed",
      );
    },
  });
}

/**
 * Sign out ALL of the user's OTHER sessions in one step (`signOutOtherDevices`) — the
 * bulk counterpart, guarded by the same single password-UIA. Refreshes the device list
 * on success; a wrong password rejects `InvalidInput` (inline, toast suppressed).
 */
export function useSignOutOtherDevices() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  return useMutation<undefined, DataLayerError, { password: string }>({
    meta: { suppressErrorToast: true },
    mutationFn: async ({ password }) => {
      logger.info(
        { event: "e2ee.device_signout_all.attempt", module: MODULE },
        "Sign-out-all-other-devices attempt",
      );
      await dataLayer.signOutOtherDevices(password);
      return undefined;
    },
    onSuccess: () => {
      logger.info(
        { event: "e2ee.device_signout_all.success", module: MODULE },
        "Sign-out-all-other-devices succeeded",
      );
      void queryClient.invalidateQueries({ queryKey: ["devices"] });
    },
    onError: (error) => {
      logger.warn(
        { event: "e2ee.device_signout_all.failed", module: MODULE, code: error.code },
        "Sign-out-all-other-devices failed",
      );
    },
  });
}
