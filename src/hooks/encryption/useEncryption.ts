import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EncryptionBootstrapDTO, EncryptionStateDTO } from "@chat/contracts/dtos/auth";
import { useDataLayer } from "../../data/data-layer-context";
import type { DataLayerError } from "../../data/errors";
import { useLogger } from "../../lib/log-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";

const MODULE = "hooks/encryption/useEncryption";

/**
 * Read the session's E2EE status ({@link EncryptionStateDTO}). Never throws in
 * the data layer; invalidated on `session.state` (login/logout) alongside the
 * session, and after {@link useBootstrapEncryption} completes.
 */
export function useEncryptionState() {
  const dataLayer = useDataLayer();
  return useQuery<EncryptionStateDTO>({
    queryKey: QUERY_KEYS.encryption,
    queryFn: () => dataLayer.getEncryptionState(),
    staleTime: STALE_TIMES.detail,
  });
}

/**
 * Set up E2EE for the account (cross-signing + secret storage + key backup) via
 * `bootstrapEncryption`, deriving Secret Storage from the user's chosen recovery
 * passphrase (the mutation variable). Returns the one-time base58 escrow key on
 * first setup (`{ recoveryKey }`), or `{ recoveryKey: null }` if already set up.
 * Idempotent and single-flight in the data layer. Its own surface renders
 * progress/errors, so the shared error toast is suppressed. Refreshes the
 * encryption state on success.
 */
export function useBootstrapEncryption() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  return useMutation<EncryptionBootstrapDTO, DataLayerError, string>({
    meta: { suppressErrorToast: true },
    mutationFn: (passphrase: string) => {
      logger.info({ event: "e2ee.bootstrap.attempt", module: MODULE }, "E2EE bootstrap attempt");
      return dataLayer.bootstrapEncryption(passphrase);
    },
    onSuccess: () => {
      logger.info({ event: "e2ee.bootstrap.success", module: MODULE }, "E2EE bootstrap succeeded");
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.encryption });
    },
    onError: (error) => {
      logger.error(
        { event: "e2ee.bootstrap.failed", module: MODULE, code: error.code },
        "E2EE bootstrap failed",
      );
    },
  });
}

/**
 * Rotate the account's recovery passphrase for an already-set-up account via
 * `changeRecoveryPassphrase` (the existing-user migration). Unlike
 * {@link useBootstrapEncryption}, this NEVER routes through fresh bootstrap
 * (which would reset key backup); the data layer re-encrypts the existing
 * cross-signing/backup secrets to a new passphrase-derived Secret Storage key.
 * This REPLACES the default key, so the previous recovery key stops working —
 * the caller warns the user before running it. Returns the NEW base58 escrow.
 * Its own surface renders progress/errors, so the shared error toast is
 * suppressed. Refreshes the encryption state on success.
 */
export function useChangeRecoveryPassphrase() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  return useMutation<EncryptionBootstrapDTO, DataLayerError, string>({
    meta: { suppressErrorToast: true },
    mutationFn: (passphrase: string) => {
      logger.info(
        { event: "e2ee.rotate.attempt", module: MODULE },
        "E2EE passphrase rotation attempt",
      );
      return dataLayer.changeRecoveryPassphrase(passphrase);
    },
    onSuccess: () => {
      logger.info(
        { event: "e2ee.rotate.success", module: MODULE },
        "E2EE passphrase rotation succeeded",
      );
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.encryption });
    },
    onError: (error) => {
      logger.error(
        { event: "e2ee.rotate.failed", module: MODULE, code: error.code },
        "E2EE passphrase rotation failed",
      );
    },
  });
}

/**
 * Restore E2EE on this device from the user's recovery code via
 * `restoreEncryption` (a new device where the account is already set up). Refreshes
 * the encryption state on success. A wrong code rejects `InvalidInput` — expected +
 * user-correctable, so it's logged at warn and the toast is suppressed (the entry
 * surface shows the error inline).
 */
export function useRestoreEncryption() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  // TData is `undefined` (not `void`) so the mutation generics stay lint-clean; the
  // restore itself resolves to nothing.
  return useMutation<undefined, DataLayerError, string>({
    meta: { suppressErrorToast: true },
    mutationFn: async (recoveryKey: string) => {
      logger.info({ event: "e2ee.restore.attempt", module: MODULE }, "E2EE restore attempt");
      await dataLayer.restoreEncryption(recoveryKey);
      return undefined;
    },
    onSuccess: () => {
      logger.info({ event: "e2ee.restore.success", module: MODULE }, "E2EE restore succeeded");
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.encryption });
    },
    onError: (error) => {
      logger.warn(
        { event: "e2ee.restore.failed", module: MODULE, code: error.code },
        "E2EE restore failed",
      );
    },
  });
}

/**
 * Lost-code reset mutation. The current data-layer contract rejects this as
 * `Unsupported` because the SDK deletes encryption state before UIA can complete.
 * Kept as a narrow mutation wrapper for callers/tests that need to exercise the
 * explicit refusal path.
 */
export function useResetEncryption() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  return useMutation<EncryptionBootstrapDTO, DataLayerError, string>({
    meta: { suppressErrorToast: true },
    mutationFn: (password: string) => {
      logger.info({ event: "e2ee.reset.attempt", module: MODULE }, "E2EE reset attempt");
      return dataLayer.resetEncryption(password);
    },
    onSuccess: () => {
      logger.warn(
        { event: "e2ee.reset.success", module: MODULE },
        "E2EE reset succeeded (old encrypted history dropped)",
      );
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.encryption });
    },
    onError: (error) => {
      logger.warn(
        { event: "e2ee.reset.failed", module: MODULE, code: error.code },
        "E2EE reset failed",
      );
    },
  });
}
