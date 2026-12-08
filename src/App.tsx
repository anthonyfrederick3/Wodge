import { LoginForm } from "./components/auth/LoginForm";
import { LoginBackdrop } from "./components/auth/LoginBackdrop";
import { Shell } from "./components/Shell";
import { Toaster } from "./components/Toaster";
import { useSession } from "./hooks/auth/useSession";
import { useRuntimeConfig } from "./lib/config-context";
import { parseAddLibraryHash } from "./board/add-library-link";
import { useAddLibraryImport } from "./board/use-add-library-import";

export function App() {
  const config = useRuntimeConfig();
  const session = useSession();
  const signedIn = session.isSuccess && session.data !== null;
  // The asset store's "Add to Excalidraw" link, completed once signed in.
  useAddLibraryImport(signedIn);

  // Signed in: a full-height two-pane shell. Signed out / loading: a centered
  // card with the app title.
  if (signedIn) {
    return (
      <>
        <Shell />
        <Toaster />
      </>
    );
  }

  return (
    <main className="relative mx-auto flex min-h-full max-w-md flex-col px-4 py-10 sm:py-16">
      <LoginBackdrop />
      <div className="relative z-10 flex flex-col gap-6">
        <h1 className="text-3xl font-semibold tracking-tight">{config.branding.appName}</h1>
        {session.isLoading && <p className="text-fg-muted">Loading…</p>}
        {session.isSuccess && session.data === null && (
          <>
            {/* Why an asset-store link landed on a login screen: the import
                waits in the URL for the session it needs. */}
            {parseAddLibraryHash(window.location.hash) !== null && (
              <p className="rounded-lg border border-border bg-surface p-3 text-sm text-fg-muted">
                Sign in to add the Excalidraw asset library to your account.
              </p>
            )}
            <SignInArea />
          </>
        )}
      </div>
      <Toaster />
    </main>
  );
}

/**
 * Chooses which sign-in UI to show based on enabled features. Falls back to a
 * "no methods available" notice when both password and SSO are disabled —
 * which is a valid deployment state (e.g., a kiosk that doesn't yet have an
 * IdP wired up), and a useful message for an end user encountering it.
 */
function SignInArea() {
  const config = useRuntimeConfig();
  const anyMethod = config.features.allowPasswordLogin || config.features.allowSso;

  if (!anyMethod) {
    return (
      <section
        aria-labelledby="no-auth-heading"
        className="rounded-lg border border-border bg-surface p-6"
      >
        <h2 id="no-auth-heading" className="text-lg font-semibold">
          No sign-in methods available
        </h2>
        <p className="mt-2 text-sm text-fg-muted">
          This deployment has no sign-in methods enabled. Contact your administrator.
        </p>
      </section>
    );
  }

  // LoginForm renders whichever methods are enabled (password fields and/or the
  // SSO button), so show it whenever either is on (the no-method case bailed above).
  return <LoginForm />;
}
