import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { useDataLayer } from "../../data/data-layer-context";
import { DataLayerError } from "../../data/errors";
import { useLogger } from "../../lib/log-context";
import { clearMediaBlobCache } from "../media/media-blob-cache";
import { QUERY_KEYS } from "../../lib/query";

export interface PasswordLoginArgs {
  server: string;
  username: string;
  password: string;
}

/**
 * Mutation that calls the data layer's password login. On success, primes the
 * session cache with the returned `SessionDTO` so consumers see the signed-in
 * state without an extra round-trip.
 *
 * Errors propagate as the data layer's typed `DataLayerError`; the form
 * consumes `mutation.error` and dispatches on `code`.
 *
 * Emits structured log lines on attempt, success, and failure. The scrubber
 * in `lib/log.ts` ensures the password and server-URL details never reach a
 * sink — only allowlisted fields (event, code, module) pass through.
 */
export function usePasswordLogin() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  return useMutation({
    // LoginForm renders a curated inline error (renderLoginError); skip the toast.
    meta: { suppressErrorToast: true },
    mutationFn: ({ server, username, password }: PasswordLoginArgs) => {
      logger.info(
        { event: "login.password.attempt", module: "hooks/auth/useLogin" },
        "Password login attempt",
      );
      return dataLayer.loginPassword(server, username, password);
    },
    onSuccess: (session) => {
      logger.info(
        { event: "login.password.success", module: "hooks/auth/useLogin" },
        "Password login succeeded",
      );
      // Defense-in-depth: drop any media blobs left from a prior session before
      // priming the new one, so a login that wasn't preceded by an explicit
      // logout can't reuse the previous user's cached avatars (IL-4).
      clearMediaBlobCache();
      queryClient.setQueryData<SessionDTO | null>(QUERY_KEYS.session, session);
    },
    onError: (error) => {
      const code = DataLayerError.is(error) ? error.code : "Unknown";
      logger.warn(
        { event: "login.password.failed", code, module: "hooks/auth/useLogin" },
        "Password login failed",
      );
    },
  });
}
