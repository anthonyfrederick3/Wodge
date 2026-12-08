import { useState } from "react";
import { useMyUserId } from "../../hooks/auth/useSession";
import {
  useCreateUser,
  useDeactivateUser,
  useResetUserPassword,
  useServerUsers,
} from "../../hooks/admin/useServerAdmin";
import { Badge } from "../primitives/Badge";
import { Button } from "../primitives/Button";
import { FilterableList } from "../primitives/FilterableList";
import { InlineConfirm } from "../primitives/InlineConfirm";
import { InlineError } from "../primitives/InlineError";
import { Input } from "../primitives/Input";
import { MediaAvatar } from "../primitives/MediaAvatar";

/**
 * The manage console's server-level Users view (M8, authority model A): every
 * account on the homeserver, via the Synapse Admin API with the signed-in
 * user's OWN token. The console only shows this section when the homeserver
 * accepts that account as a server admin (`isServerAdmin`), and the server
 * re-authorizes every action — the client never holds extra authority.
 *
 * Actions kept deliberately narrow for this slice: deactivate (destructive,
 * two-step confirm; deactivating YOURSELF is refused by the data layer) and
 * password reset (logs the account's sessions out). Account creation and
 * erasure are separate, heavier surfaces if ever needed.
 */
export function ManageServerUsers() {
  const users = useServerUsers();
  const deactivate = useDeactivateUser();
  const resetPassword = useResetUserPassword();
  const createUser = useCreateUser();
  const [newLocalpart, setNewLocalpart] = useState("");
  const [createPassword, setCreatePassword] = useState("");
  const [newDisplayName, setNewDisplayName] = useState("");
  // At most one open per-user action at a time (confirm or password entry).
  const [confirmingDeactivate, setConfirmingDeactivate] = useState<string | null>(null);
  const [resettingFor, setResettingFor] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState("");

  const myUserId = useMyUserId();

  const closeActions = (): void => {
    setConfirmingDeactivate(null);
    setResettingFor(null);
    setNewPassword("");
    deactivate.reset();
    resetPassword.reset();
  };

  return (
    <FilterableList
      items={users.data ?? []}
      isLoading={users.isLoading}
      isError={users.isError}
      errorMessage={users.error?.message}
      matches={(account, needle) =>
        account.userId.toLowerCase().includes(needle) ||
        (account.displayName ?? "").toLowerCase().includes(needle)
      }
      getKey={(account) => account.userId}
      filterLabel="Filter accounts"
      filterPlaceholder="Filter accounts…"
      loadingLabel="Loading accounts…"
      errorLabel="Couldn’t load accounts"
      emptyLabel="No accounts."
      noMatchLabel="No account matches."
      header={
        <>
          <p className="text-sm text-fg-muted">
            Every account on this homeserver. Actions here use your own admin account — the server
            authorizes each one.
          </p>
          {/* Create an account — localpart is qualified to the home domain. */}
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const localpart = newLocalpart.trim();
              if (localpart === "" || createPassword === "" || createUser.isPending) return;
              createUser.mutate(
                {
                  localpart,
                  password: createPassword,
                  ...(newDisplayName.trim() !== "" ? { displayName: newDisplayName.trim() } : {}),
                },
                {
                  onSuccess: () => {
                    setNewLocalpart("");
                    setCreatePassword("");
                    setNewDisplayName("");
                  },
                },
              );
            }}
          >
            <Input
              value={newLocalpart}
              onChange={(e) => {
                setNewLocalpart(e.target.value);
              }}
              placeholder="username"
              aria-label="New account username"
              className="w-36 text-sm"
            />
            <Input
              type="password"
              value={createPassword}
              onChange={(e) => {
                setCreatePassword(e.target.value);
              }}
              placeholder="password"
              aria-label="New account password"
              className="w-36 text-sm"
            />
            <Input
              value={newDisplayName}
              onChange={(e) => {
                setNewDisplayName(e.target.value);
              }}
              placeholder="display name (optional)"
              aria-label="New account display name"
              className="w-44 text-sm"
            />
            <Button
              type="submit"
              size="sm"
              disabled={newLocalpart.trim() === "" || createPassword === "" || createUser.isPending}
            >
              {createUser.isPending ? "Creating…" : "Create account"}
            </Button>
          </form>
          {createUser.isError && <InlineError>{createUser.error.message}</InlineError>}
        </>
      }
      renderRow={(account) => (
        <>
          <div className="flex items-center gap-2">
            <MediaAvatar name={account.displayName ?? account.userId} mxc={undefined} size="sm" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">
                {account.displayName ?? account.userId}
              </p>
              <p className="truncate text-xs text-fg-muted">{account.userId}</p>
            </div>
            {account.isServerAdmin && <Badge>server admin</Badge>}
            {account.deactivated && <Badge>deactivated</Badge>}
            {account.userId === myUserId && <Badge>you</Badge>}
            {!account.deactivated &&
              account.userId !== myUserId &&
              confirmingDeactivate !== account.userId &&
              resettingFor !== account.userId && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      closeActions();
                      setResettingFor(account.userId);
                    }}
                  >
                    Reset password
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      closeActions();
                      setConfirmingDeactivate(account.userId);
                    }}
                  >
                    Deactivate
                  </Button>
                </>
              )}
          </div>
          {confirmingDeactivate === account.userId && (
            <div className="mt-2 flex items-center gap-2">
              <InlineConfirm
                question={`Deactivate ${account.userId}? They’re signed out everywhere and can’t log back in.`}
                confirmLabel="Deactivate"
                busyLabel="Deactivating…"
                busy={deactivate.isPending}
                onConfirm={() => {
                  deactivate.mutate(account.userId, { onSuccess: closeActions });
                }}
                onCancel={closeActions}
              />
            </div>
          )}
          {confirmingDeactivate === account.userId && deactivate.isError && (
            <InlineError>{deactivate.error.message}</InlineError>
          )}
          {resettingFor === account.userId && (
            <div className="mt-2 flex flex-col gap-2">
              <span className="text-xs text-fg-muted">
                Set a new password for {account.userId} — their other sessions are signed out.
              </span>
              <div className="flex gap-2">
                {/* The input absorbs the slack (min-w-0 so it can shrink); the
                    buttons keep their content width instead of squeezing the
                    label onto its own border. */}
                <Input
                  type="password"
                  aria-label={`New password for ${account.userId}`}
                  value={newPassword}
                  disabled={resetPassword.isPending}
                  className="min-w-0 flex-1"
                  onChange={(e) => {
                    setNewPassword(e.target.value);
                  }}
                />
                <Button
                  size="sm"
                  className="shrink-0 whitespace-nowrap"
                  disabled={newPassword === "" || resetPassword.isPending}
                  onClick={() => {
                    resetPassword.mutate(
                      { userId: account.userId, newPassword },
                      { onSuccess: closeActions },
                    );
                  }}
                >
                  {resetPassword.isPending ? "Setting…" : "Set password"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="shrink-0"
                  onClick={closeActions}
                  disabled={resetPassword.isPending}
                >
                  Cancel
                </Button>
              </div>
              {resetPassword.isError && <InlineError>{resetPassword.error.message}</InlineError>}
            </div>
          )}
        </>
      )}
    />
  );
}
