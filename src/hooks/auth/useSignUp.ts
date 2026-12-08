import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { useDataLayer } from "../../data/data-layer-context";
import { DataLayerError } from "../../data/errors";
import { useLogger } from "../../lib/log-context";
import { QUERY_KEYS } from "../../lib/query";
import { clearMediaBlobCache } from "../media/media-blob-cache";

export const MIN_PASSWORD_LENGTH = 8;

export interface SignUpArgs {
  server: string;
  username: string;
  password: string;
  confirmation: string;
}

export function useSignUp() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: async ({ server, username, password, confirmation }: SignUpArgs) => {
      const name = username.trim().toLowerCase();
      if (!/^[a-z0-9.=/-][a-z0-9._=/-]*$/.test(name)) {
        throw DataLayerError.of(
          "InvalidInput",
          "Usernames can only use letters, numbers, dots, dashes and underscores, and can't start with an underscore.",
        );
      }
      if (password.length < MIN_PASSWORD_LENGTH) {
        throw DataLayerError.of(
          "InvalidInput",
          `Use a password with at least ${String(MIN_PASSWORD_LENGTH)} characters.`,
        );
      }
      if (password !== confirmation) {
        throw DataLayerError.of("InvalidInput", "The passwords don't match.");
      }
      await dataLayer.registerAccount(server, name, password);
      try {
        return await dataLayer.loginPassword(server, name, password);
      } catch {
        throw DataLayerError.of(
          "NotAuthenticated",
          "Your account was created, but signing in failed. Go back to sign in and try there.",
        );
      }
    },
    onSuccess: (session) => {
      logger.info({ event: "signup.success", module: "hooks/auth/useSignUp" }, "Sign-up succeeded");
      clearMediaBlobCache();
      queryClient.setQueryData<SessionDTO | null>(QUERY_KEYS.session, session);
    },
    onError: (error) => {
      const code = DataLayerError.is(error) ? error.code : "Unknown";
      logger.warn(
        { event: "signup.failed", code, module: "hooks/auth/useSignUp" },
        "Sign-up failed",
      );
    },
  });
}
