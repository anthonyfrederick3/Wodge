import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { AdminRoomDTO, AdminUserDTO, AdminUserUpdate } from "@chat/contracts/dtos/admin";
import { useDataLayer } from "../../data/data-layer-context";
import type { DataLayerError } from "../../data/errors";
import { useLogger } from "../../lib/log-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";

const MODULE = "hooks/admin/useServerAdmin";

/**
 * One page bounds the console's admin lists for now; true pagination of the
 * admin views is deferred until a deployment outgrows it.
 */
const ADMIN_PAGE_LIMIT = 500;

/**
 * Shared shape for the server-admin LIST views (users, rooms): a homeserver-only
 * query that mounts with its section and shares the module's stale/enabled
 * conventions. Keeps the two list hooks from drifting (RD2).
 */
function useAdminList<T>(
  key: readonly unknown[],
  fetch: (dataLayer: MatrixDataLayer) => Promise<T[]>,
  options: { enabled?: boolean },
) {
  const dataLayer = useDataLayer();
  return useQuery<T[], DataLayerError>({
    queryKey: key,
    queryFn: () => fetch(dataLayer),
    enabled: options.enabled ?? true,
    staleTime: STALE_TIMES.detail,
  });
}

/**
 * Shared shape for the server-admin MUTATIONS (deactivate / reset / destroy /
 * create): warn-log attempt/success/failure under a stable `event` prefix,
 * suppress the shared toast (the surfaces render errors inline), and invalidate
 * the given query families on success. Collapses four near-identical hooks (RD1).
 */
function useAdminMutation<TData, TVars>(config: {
  /** Structured-log event prefix, e.g. `admin.deactivate` → `.attempt/.success/.failed`. */
  event: string;
  /** Human label for the log message, e.g. "Account deactivation". */
  label: string;
  run: (dataLayer: MatrixDataLayer, vars: TVars) => Promise<TData>;
  /** Query keys to invalidate on success (prefix-matched, like the router). */
  invalidate?: readonly (readonly unknown[])[];
}) {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  return useMutation<TData, DataLayerError, TVars>({
    meta: { suppressErrorToast: true },
    mutationFn: (vars) => {
      logger.warn({ event: `${config.event}.attempt`, module: MODULE }, `${config.label} attempt`);
      return config.run(dataLayer, vars);
    },
    onSuccess: () => {
      logger.warn(
        { event: `${config.event}.success`, module: MODULE },
        `${config.label} succeeded`,
      );
      for (const key of config.invalidate ?? []) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
    onError: (error) => {
      logger.warn(
        { event: `${config.event}.failed`, module: MODULE, code: error.code },
        `${config.label} failed`,
      );
    },
  });
}

/**
 * The server-admin gate probe (M8, model A): true only when the HOMESERVER
 * accepts the signed-in account on the Admin API. Gates whether the manage
 * console offers the Users section — every action is still authorized
 * server-side per call.
 */
export function useIsServerAdmin() {
  const dataLayer = useDataLayer();
  return useQuery<boolean>({
    queryKey: QUERY_KEYS.serverAdmin,
    queryFn: () => dataLayer.isServerAdmin(),
    staleTime: STALE_TIMES.list,
  });
}

/** The homeserver's accounts (server admins only). Mount only when the view is open. */
export function useServerUsers(options: { enabled?: boolean } = {}) {
  return useAdminList<AdminUserDTO>(
    QUERY_KEYS.serverUsers,
    async (dataLayer) => (await dataLayer.listUsers(null, ADMIN_PAGE_LIMIT)).items,
    options,
  );
}

/** Every room on the homeserver (server admins only) — org-wide oversight. */
export function useServerRooms(options: { enabled?: boolean } = {}) {
  return useAdminList<AdminRoomDTO>(
    QUERY_KEYS.serverRooms,
    async (dataLayer) => (await dataLayer.listAllRooms(null, ADMIN_PAGE_LIMIT)).items,
    options,
  );
}

/** Deactivate an account (DESTRUCTIVE — the view confirms first). */
export function useDeactivateUser() {
  return useAdminMutation<undefined, string>({
    event: "admin.deactivate",
    label: "Account deactivation",
    run: async (dataLayer, userId) => {
      await dataLayer.deactivateUser(userId);
      return undefined;
    },
    invalidate: [QUERY_KEYS.serverUsers],
  });
}

/** Set a new password for an account, logging out its sessions. */
export function useResetUserPassword() {
  return useAdminMutation<undefined, { userId: string; newPassword: string }>({
    event: "admin.password_reset",
    label: "Account password reset",
    run: async (dataLayer, { userId, newPassword }) => {
      await dataLayer.resetUserPassword(userId, newPassword);
      return undefined;
    },
    // No invalidate: a password reset changes none of the listed fields, so
    // refetching the whole 500-row user list would be wasted work (P6).
  });
}

/**
 * Destroy a room server-side (DESTRUCTIVE — the view confirms first). Invalidates
 * the server list AND the admin's own room/space families: a destroyed room can
 * be a space, and a purge can delete the very leave events sync would deliver,
 * so we can't lean on a `room.removed` event to refresh the rail/tree.
 */
export function useDestroyRoom() {
  return useAdminMutation<undefined, string>({
    event: "admin.destroy_room",
    label: "Room destroy",
    run: async (dataLayer, roomId) => {
      await dataLayer.destroyRoom(roomId);
      return undefined;
    },
    invalidate: [
      QUERY_KEYS.serverRooms,
      QUERY_KEYS.rooms,
      QUERY_KEYS.spaces,
      ["spaceTree"],
      ["spaceRooms"],
    ],
  });
}

/** Create a new account (server admins only). Surfaces errors inline. */
export function useCreateUser() {
  return useAdminMutation<
    AdminUserDTO,
    { localpart: string; password: string; displayName?: string }
  >({
    event: "admin.create_user",
    label: "Account create",
    run: (dataLayer, { localpart, password, displayName }) =>
      dataLayer.createUser(localpart, password, displayName),
    invalidate: [QUERY_KEYS.serverUsers],
  });
}

/**
 * Update an account's server-admin flag and/or profile (toggle admin, clear the
 * display name / avatar). Invalidates the user list so the changed admin badge or
 * cleared name is reflected. The self-guard (no changing your OWN admin flag) is
 * enforced by the data layer, surfaced here as an inline `InvalidInput` error.
 */
export function useUpdateAdminUser() {
  return useAdminMutation<undefined, { userId: string; patch: AdminUserUpdate }>({
    event: "admin.update_user",
    label: "Account update",
    run: async (dataLayer, { userId, patch }) => {
      await dataLayer.updateAdminUser(userId, patch);
      return undefined;
    },
    invalidate: [QUERY_KEYS.serverUsers],
  });
}
