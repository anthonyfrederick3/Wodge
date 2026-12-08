import { useId, useState } from "react";
import { DataLayerError } from "../../data/errors";
import { usePasswordLogin } from "../../hooks/auth/useLogin";
import { useLoginSso } from "../../hooks/auth/useLoginSso";
import { useServerInfo } from "../../hooks/auth/useServerInfo";
import { useRuntimeConfig } from "../../lib/config-context";
import { Button } from "../primitives/Button";
import { Input } from "../primitives/Input";

/**
 * The sign-in surface. Renders whichever methods the deployment enables: a
 * password form (`allowPasswordLogin`) and/or a "Sign in with SSO" button
 * (`allowSso`), over a shared server field (hidden when the server is pinned).
 * Password submits to `usePasswordLogin`; SSO runs the popup flow via
 * `useLoginSso`. Both surface a `DataLayerError` whose `code` we dispatch on.
 *
 * Accessibility:
 *   - Inputs labelled via `htmlFor` + generated ids (one per mount, no
 *     collisions if two LoginForms ever mount).
 *   - The whole form is wrapped in `<form>` with an accessible name via
 *     `aria-labelledby` so screen readers announce "Sign in form".
 *   - Errors are surfaced through `role="alert"` so they announce when they
 *     appear without focus shifting.
 *   - Action buttons are disabled while their mutation is pending.
 */
export function LoginForm() {
  const headingId = useId();
  const serverId = useId();
  const usernameId = useId();
  const passwordId = useId();
  const errorId = useId();

  const config = useRuntimeConfig();
  const allowPassword = config.features.allowPasswordLogin;
  const allowSso = config.features.allowSso;
  const [server, setServer] = useState(config.homeserver.defaultUrl ?? "");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const login = usePasswordLogin();
  const sso = useLoginSso();
  // Discover what the ENTERED server supports (debounced). Only consumed by the
  // SSO affordances, so it's disabled entirely when the deployment forbids SSO.
  const serverInfo = useServerInfo(server, allowSso);
  // Gate the SSO button on DISCOVERED support — but fail OPEN to the deployment
  // config: only a SUCCESSFUL discovery that positively says "no SSO" hides it
  // (a network blip or a locked-down /login must not brick an SSO deployment).
  const ssoKnownUnsupported = serverInfo.isSuccess && !serverInfo.data.supportsSso;
  const showSso = allowSso && !ssoKnownUnsupported;
  // Per-IdP buttons when discovery lists the server's identity providers;
  // otherwise one generic button (the homeserver shows its own picker).
  const idps = serverInfo.data?.ssoIdentityProviders ?? [];
  // Single-flight: only one auth attempt at a time. While either is pending,
  // every auth action is disabled so a second flow can't race in and replace the
  // session (e.g. submitting a password while the SSO popup is still open).
  const busy = login.isPending || sso.isPending;

  return (
    <form
      aria-labelledby={headingId}
      className="flex flex-col gap-5 rounded-lg border border-border bg-surface p-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        // Submit (incl. Enter) runs whichever method is enabled — never a blind
        // empty-credential password login in an SSO-only deployment.
        if (allowPassword) login.mutate({ server, username, password });
        else if (showSso) sso.mutate({ server });
      }}
    >
      <h2 id={headingId} className="text-lg font-semibold">
        Sign in
      </h2>

      {config.homeserver.pinned ? (
        // When the deployment pins a server URL, hide the input entirely so
        // users can't change it. The form still submits with the pinned URL.
        <p className="rounded-md bg-surface-muted px-3 py-2 text-sm text-fg-muted">
          Server: <strong className="text-fg">{server}</strong>
        </p>
      ) : (
        <Field id={serverId} label="Server URL">
          <Input
            id={serverId}
            type="url"
            autoComplete="url"
            required
            value={server}
            onChange={(e) => {
              setServer(e.currentTarget.value);
            }}
          />
        </Field>
      )}

      {allowPassword && (
        <>
          <Field id={usernameId} label="Username">
            <Input
              id={usernameId}
              type="text"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => {
                setUsername(e.currentTarget.value);
              }}
            />
          </Field>

          <Field id={passwordId} label="Password">
            <Input
              id={passwordId}
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => {
                setPassword(e.currentTarget.value);
              }}
            />
          </Field>

          <Button type="submit" disabled={busy} className="mt-2">
            {login.isPending ? "Signing in…" : "Sign in"}
          </Button>

          {login.isError && (
            <p
              id={errorId}
              role="alert"
              className="rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger"
            >
              {renderLoginError(login.error)}
            </p>
          )}
        </>
      )}

      {showSso && (
        <>
          {allowPassword && (
            <div className="flex items-center gap-3 text-xs text-fg-muted">
              <span className="h-px flex-1 bg-border" />
              or
              <span className="h-px flex-1 bg-border" />
            </div>
          )}
          {idps.length > 0 ? (
            // The server advertises its identity providers — one button per IdP,
            // each starting the flow at that provider directly (no server picker).
            idps.map((idp) => (
              <Button
                key={idp.id}
                type="button"
                variant={allowPassword ? "secondary" : "primary"}
                disabled={busy}
                onClick={() => {
                  if (!busy) sso.mutate({ server, idpId: idp.id });
                }}
              >
                {sso.isPending ? "Opening sign-in…" : `Continue with ${idp.name}`}
              </Button>
            ))
          ) : (
            <Button
              type="button"
              variant={allowPassword ? "secondary" : "primary"}
              disabled={busy}
              onClick={() => {
                if (!busy) sso.mutate({ server });
              }}
            >
              {sso.isPending ? "Opening sign-in…" : "Sign in with SSO"}
            </Button>
          )}

          {sso.isError && (
            <p
              role="alert"
              className="rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger"
            >
              {renderSsoError(sso.error)}
            </p>
          )}
        </>
      )}
    </form>
  );
}

/**
 * Form-field wrapper that pairs a label with its input. Inline rather than a
 * separate component file because it's currently used in one place; gets
 * extracted to `primitives/FormField.tsx` when a second consumer lands.
 */
function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}

/**
 * Translate a thrown error into a user-facing message. The presentation
 * mapping for full `AppErrorCode` semantics will live in
 * `src/lib/error-presentation.ts` once it lands; this is the local subset
 * relevant to sign-in.
 */
function renderLoginError(error: unknown): string {
  if (DataLayerError.is(error)) {
    switch (error.code) {
      case "InvalidInput":
        return "Please fill in every field with a valid value.";
      case "NotAuthenticated":
        return "Invalid username or password.";
      case "NetworkError":
      case "Timeout":
        return "Couldn't reach the server. Check your connection and try again.";
      case "ServerError":
        return "The server had a problem signing you in. Try again in a moment.";
      default:
        return error.message;
    }
  }
  return "Something went wrong. Try again.";
}

/**
 * SSO errors carry useful messages directly (pop-up blocked, window closed,
 * state mismatch), so surface those verbatim; a `DataLayerError` from the token
 * exchange still gets the shared code mapping.
 */
function renderSsoError(error: unknown): string {
  if (DataLayerError.is(error)) return renderLoginError(error);
  if (error instanceof Error) return error.message;
  return "Something went wrong. Try again.";
}
