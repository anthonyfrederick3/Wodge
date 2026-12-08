import { useState } from "react";
import { useMyUserId } from "../../hooks/auth/useSession";
import {
  useCreateUser,
  useDeactivateUser,
  useResetUserPassword,
  useServerUsers,
  useUpdateAdminUser,
} from "../../hooks/admin/useServerAdmin";
import { ActionMenu, ActionMenuItem } from "../primitives/ActionMenu";
import { Badge } from "../primitives/Badge";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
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
 * Actions: deactivate (destructive, two-step confirm; deactivating YOURSELF is
 * refused by the data layer), password reset (logs the account's sessions out),
 * toggle server-admin (two-step confirm; changing your OWN admin flag is refused),
 * and clear the display name / avatar. Creating an account is the banner's
 * `CreateUserButton`; account erasure is a separate, heavier surface if needed.
 */
export function ManageServerUsers() {
  const users = useServerUsers();
  const deactivate = useDeactivateUser();
  const resetPassword = useResetUserPassword();
  const updateUser = useUpdateAdminUser();
  // At most one open per-user action at a time (confirm or password entry).
  const [confirmingDeactivate, setConfirmingDeactivate] = useState<string | null>(null);
  const [confirmingAdmin, setConfirmingAdmin] = useState<string | null>(null);
  const [resettingFor, setResettingFor] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState("");
  // Whose row a direct profile-clear error belongs to (the update mutation is
  // shared across rows, so scope its inline error to the account it was fired on).
  const [updateTargetId, setUpdateTargetId] = useState<string | null>(null);

  const myUserId = useMyUserId();

  // One shared `updateUser` / `deactivate` / `resetPassword` mutation backs every
  // row, and closeActions() resets whichever is in flight — so opening a second
  // action mid-flight would reassign the inline error and let a stale completion
  // close the newer entry. Gate every trigger on "nothing else running"; the ops
  // are quick, so the brief disable is invisible in practice.
  const actionPending = updateUser.isPending || deactivate.isPending || resetPassword.isPending;

  const closeActions = (): void => {
    setConfirmingDeactivate(null);
    setConfirmingAdmin(null);
    setResettingFor(null);
    setNewPassword("");
    deactivate.reset();
    resetPassword.reset();
    updateUser.reset();
    setUpdateTargetId(null);
  };

  const clearProfile = (userId: string, patch: { displayName: "" } | { avatarUrl: "" }): void => {
    if (actionPending) return;
    closeActions();
    setUpdateTargetId(userId);
    updateUser.mutate({ userId, patch });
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
        <p className="text-sm text-fg-muted">
          Every account on this homeserver. Actions use your own admin account — the server
          authorizes each one.
        </p>
      }
      renderRow={(account) => (
        <>
          {/* Identity grows and truncates; every action lives behind one ⋯ menu
              so the row stays calm on desktop and mobile alike — the console's
              single action model (parity with member/message actions). The menu
              hides while this row has a confirm/reset panel open below. */}
          <div className="flex items-center gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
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
            </div>
            {!account.deactivated &&
              account.userId !== myUserId &&
              confirmingDeactivate !== account.userId &&
              confirmingAdmin !== account.userId &&
              resettingFor !== account.userId && (
                <ActionMenu label={`Manage ${account.displayName ?? account.userId}`}>
                  <ActionMenuItem
                    disabled={actionPending}
                    onSelect={() => {
                      closeActions();
                      setConfirmingAdmin(account.userId);
                    }}
                  >
                    {account.isServerAdmin ? "Revoke admin" : "Make admin"}
                  </ActionMenuItem>
                  {account.displayName !== null && (
                    <ActionMenuItem
                      disabled={actionPending}
                      onSelect={() => {
                        clearProfile(account.userId, { displayName: "" });
                      }}
                    >
                      Clear name
                    </ActionMenuItem>
                  )}
                  <ActionMenuItem
                    disabled={actionPending}
                    onSelect={() => {
                      clearProfile(account.userId, { avatarUrl: "" });
                    }}
                  >
                    Clear avatar
                  </ActionMenuItem>
                  <ActionMenuItem
                    disabled={actionPending}
                    onSelect={() => {
                      closeActions();
                      setResettingFor(account.userId);
                    }}
                  >
                    Reset password
                  </ActionMenuItem>
                  <ActionMenuItem
                    danger
                    disabled={actionPending}
                    onSelect={() => {
                      closeActions();
                      setConfirmingDeactivate(account.userId);
                    }}
                  >
                    Deactivate
                  </ActionMenuItem>
                </ActionMenu>
              )}
          </div>
          {confirmingDeactivate === account.userId && (
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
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
          {confirmingAdmin === account.userId && (
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
              <InlineConfirm
                question={
                  account.isServerAdmin
                    ? `Revoke server-admin from ${account.userId}? They lose homeserver-wide control.`
                    : `Grant server-admin to ${account.userId}? They gain full control of this homeserver.`
                }
                confirmLabel={account.isServerAdmin ? "Revoke admin" : "Make admin"}
                busyLabel="Updating…"
                busy={updateUser.isPending}
                onConfirm={() => {
                  setUpdateTargetId(account.userId);
                  updateUser.mutate(
                    { userId: account.userId, patch: { admin: !account.isServerAdmin } },
                    { onSuccess: closeActions },
                  );
                }}
                onCancel={closeActions}
              />
            </div>
          )}
          {updateTargetId === account.userId && updateUser.isError && (
            <InlineError>{updateUser.error.message}</InlineError>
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

/**
 * "New account" — the create-account action for the Users banner. Self-contained
 * (its own dialog, form, and mutation) so it can sit in the section header while
 * the list below refreshes through the create's cache invalidation (RQ), with no
 * prop wiring between the two.
 */
export function CreateUserButton() {
  const createUser = useCreateUser();
  const [open, setOpen] = useState(false);
  const [localpart, setLocalpart] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");

  const close = (): void => {
    setOpen(false);
    setLocalpart("");
    setPassword("");
    setDisplayName("");
    createUser.reset();
  };

  const canSubmit = localpart.trim() !== "" && password !== "" && !createUser.isPending;

  return (
    <>
      <Button
        size="sm"
        className="shrink-0"
        onClick={() => {
          setOpen(true);
        }}
      >
        New account
      </Button>
      {/* No dismissal while the create is in flight — Escape/backdrop/Cancel all
          call close(), which resets the mutation; detaching it mid-flight would
          let a reopen fire a second, racing create for the same localpart. */}
      <Dialog open={open} onClose={close} title="New account" dismissible={!createUser.isPending}>
        {/* localpart is qualified to the home domain by the data layer. */}
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSubmit) return;
            createUser.mutate(
              {
                localpart: localpart.trim(),
                password,
                ...(displayName.trim() !== "" ? { displayName: displayName.trim() } : {}),
              },
              { onSuccess: close },
            );
          }}
        >
          <Input
            value={localpart}
            onChange={(e) => {
              setLocalpart(e.target.value);
            }}
            placeholder="username"
            aria-label="New account username"
            className="text-sm"
          />
          <Input
            type="password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
            }}
            placeholder="password"
            aria-label="New account password"
            className="text-sm"
          />
          <Input
            value={displayName}
            onChange={(e) => {
              setDisplayName(e.target.value);
            }}
            placeholder="display name (optional)"
            aria-label="New account display name"
            className="text-sm"
          />
          {createUser.isError && <InlineError>{createUser.error.message}</InlineError>}
          <div className="flex justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={close}
              disabled={createUser.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!canSubmit}>
              {createUser.isPending ? "Creating…" : "Create account"}
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
