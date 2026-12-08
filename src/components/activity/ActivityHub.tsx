import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { useForgeSession } from "../../hooks/activity/useForgeSession";
import { useAddon } from "../../lib/use-addons";
import { useTheme } from "../../hooks/useTheme";
import { Button } from "../primitives/Button";
import {
  ActivityIcon,
  ChevronRightIcon,
  HomeIcon,
  IssueIcon,
  PlusIcon,
  PullRequestIcon,
} from "../primitives/icons";
import type { ReactNode } from "react";

/**
 * The workspace tier, fetched when somebody opens the Documents tab — not before.
 *
 * A dynamic import for the same reason `ActivitiesPanel` is one: the hub drags the
 * share dialog, the gateway client and the surface that frames the CryptPad host
 * page behind it, and none of that is reachable without this tab. Statically
 * imported it rode `Shell` -> `ActivityHub` into the eager chunk, so every visitor
 * fetched the whole editor tier before signing in — see the "workspace editor"
 * entry in `scripts/startup-bundle.mjs`, which now fails CI when this slips.
 *
 * No error boundary of its own: a chunk that will not load is caught by
 * `BootErrorBoundary` around the app, which offers a reload.
 */
const WorkspaceHub = lazy(async () => ({
  default: (await import("../workspace/WorkspaceHub")).WorkspaceHub,
}));

/** Shown while that chunk is in flight — the bare polite line `RoomView` uses. */
function WorkspaceLoading() {
  return (
    <p className="px-4 py-3 text-sm text-fg-muted" aria-live="polite">
      Loading documents…
    </p>
  );
}

/**
 * The Activity hub — the Buzz-style workspace surface that opens in the main pane
 * from the "Activity" entry above the Home conversation list. It hosts
 * cross-workspace activities; the first is Git (Forgejo), embedded from its OWN
 * pinned origin (isolation) so a Forgejo XSS can't reach the app origin. When a
 * usable forge origin is configured it embeds the forge, gated on establishing the
 * gateway session first; otherwise it shows a "not connected" placeholder.
 * Rendered in place of a conversation, so it carries its own mobile "Back".
 */
export function ActivityHub({ onBack }: { onBack: () => void }) {
  // The forge tier is read through the add-on registry — the single way any surface
  // learns whether a tier is on and its wiring. The forge state folds in the
  // app-origin isolation check (a same-origin forge resolves to disabled), so
  // nothing here ever runs against the app origin. Off => the "not connected"
  // placeholder. The Workspace (CryptPad) tier renders its own surface here: every
  // document this account can reach, in one place, because documents are user-owned
  // rather than room artifacts.
  const forge = useAddon("forge");
  const workspace = useAddon("workspace");
  const tabs = [
    ...(workspace.enabled ? [{ key: "workspace" as const, label: "Documents" }] : []),
    { key: "git" as const, label: "Git" },
  ];
  const [active, setActive] = useState<"workspace" | "git">(
    workspace.enabled ? "workspace" : "git",
  );
  const forgeOrigin = forge.enabled ? forge.wiring.origin : null;
  const forgeSession = useForgeSession(forgeOrigin);

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-3">
        <Button
          variant="ghost"
          size="sm"
          onClick={onBack}
          className="md:hidden"
          aria-label="Back to conversations"
        >
          <ChevronRightIcon className="rotate-180" />
        </Button>
        <ActivityIcon />
        <h1 className="text-sm font-semibold tracking-tight">Activity</h1>
      </header>

      {/* Tabs, not a stack. Both tiers want the WHOLE pane — the workspace mounts a
          full editor and the forge mounts the whole forge — so rendering them one
          after another gave each a squeezed strip and let the forge's "not
          connected" error bleed in under an open document. */}
      {tabs.length > 1 && (
        <div
          role="tablist"
          aria-label="Activity surfaces"
          className="flex shrink-0 gap-1 border-b border-border px-2"
        >
          {tabs.map((t) => (
            <button
              key={t.key}
              role="tab"
              type="button"
              aria-selected={active === t.key}
              className={
                active === t.key
                  ? "border-b-2 border-accent px-3 py-2 text-sm font-medium text-fg"
                  : "border-b-2 border-transparent px-3 py-2 text-sm text-fg-muted hover:text-fg"
              }
              onClick={() => {
                setActive(t.key);
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      {active === "workspace" && workspace.enabled && (
        <Suspense fallback={<WorkspaceLoading />}>
          <WorkspaceHub
            workspaceOrigin={workspace.wiring.origin}
            serviceUserId={workspace.wiring.serviceUserId ?? undefined}
          />
        </Suspense>
      )}

      {active === "git" &&
        (forgeOrigin !== null ? (
          <GitSurface
            forgeOrigin={forgeOrigin}
            established={forgeSession.data !== undefined}
            failed={forgeSession.isError}
            errorMessage={
              forgeSession.error instanceof Error ? forgeSession.error.message : undefined
            }
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <section aria-label="Git" className="rounded-lg border border-border p-4">
              <h2 className="text-sm font-semibold">Git</h2>
              <p className="mt-1 text-sm text-fg-muted">
                Forgejo is not connected yet — this is where repositories and activity will show.
              </p>
            </section>
          </div>
        ))}
    </div>
  );
}

/**
 * The app's native Git navigation over a CROSS-ORIGIN embedded forge. Because the
 * forge is a different origin, the parent cannot (and must not) touch the iframe's
 * document, location, or history: navigation sets the iframe's own `src` from an
 * ALLOWLISTED relative path against the pinned origin, and Back + theme travel a
 * narrow, origin-pinned postMessage bridge (the forge injects the listener).
 */
const GIT_NAV: readonly { key: string; label: string; path: string; icon: ReactNode }[] = [
  { key: "home", label: "Dashboard", path: "/forge/", icon: <HomeIcon /> },
  { key: "issues", label: "Issues", path: "/forge/issues", icon: <IssueIcon /> },
  { key: "pulls", label: "Pull requests", path: "/forge/pulls", icon: <PullRequestIcon /> },
  { key: "new", label: "New repository", path: "/forge/repo/create", icon: <PlusIcon /> },
];
const FORGE_HOME_PATH = "/forge/";

function GitSurface({
  forgeOrigin,
  established,
  failed,
  errorMessage,
}: {
  forgeOrigin: string;
  established: boolean;
  failed: boolean;
  errorMessage?: string | undefined;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const { resolved } = useTheme();
  const [active, setActive] = useState<string>("home");

  // Build the iframe URL from an ALLOWLISTED relative path against the PINNED
  // forge origin — never from user input or the iframe's (unreadable) location.
  const urlFor = useCallback((path: string) => new URL(path, forgeOrigin).href, [forgeOrigin]);

  // Navigate by setting the iframe element's own `src` (allowed cross-origin). We
  // never touch contentWindow.location/history/document — a cross-origin access
  // the isolation forbids and the browser would block anyway.
  const navigate = useCallback(
    (path: string) => {
      const frame = iframeRef.current;
      if (frame) frame.src = urlFor(path);
    },
    [urlFor],
  );

  // The bridge's ONLY use of contentWindow: postMessage with an EXACT targetOrigin.
  const postToForge = useCallback(
    (message: { type: "back" } | { type: "theme"; resolved: "light" | "dark" }) => {
      iframeRef.current?.contentWindow?.postMessage(message, forgeOrigin);
    },
    [forgeOrigin],
  );

  const goBack = useCallback(() => {
    postToForge({ type: "back" });
  }, [postToForge]);
  const postTheme = useCallback(() => {
    postToForge({ type: "theme", resolved });
  }, [postToForge, resolved]);

  // Inbound bridge: accept ONLY a `ready` handshake, and ONLY from OUR iframe on
  // the pinned forge origin. Never accept navigation, HTML, URLs, or commands from
  // the forge. On `ready` we push the current theme so it can't race the listener's
  // installation (the forge re-announces `ready` after every load).
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== forgeOrigin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown };
      if (data.type === "ready") postTheme();
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [forgeOrigin, postTheme]);

  // Push theme whenever the app's resolved theme changes (the forge is already
  // listening; a fresh in-forge navigation re-syncs via its `ready` handshake).
  useEffect(() => {
    postTheme();
  }, [postTheme]);

  if (established) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <nav
          aria-label="Git"
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-2 py-1.5"
        >
          <Button variant="ghost" size="sm" onClick={goBack} aria-label="Back" title="Back">
            <ChevronRightIcon className="rotate-180" />
          </Button>
          <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-border" />
          {GIT_NAV.map((item) => {
            const isActive = item.key === active;
            return (
              <Button
                key={item.key}
                variant="ghost"
                size="sm"
                onClick={() => {
                  setActive(item.key);
                  navigate(item.path);
                }}
                aria-current={isActive ? "page" : undefined}
                className={
                  isActive
                    ? "shrink-0 bg-surface-muted font-medium text-fg"
                    : "shrink-0 text-fg-muted"
                }
              >
                {item.icon}
                <span>{item.label}</span>
              </Button>
            );
          })}
        </nav>
        {/*
          The forge is embedded CROSS-ORIGIN (its own origin, pinned in config), so
          a Forgejo XSS is contained by the same-origin policy — it cannot reach the
          app origin's E2EE keys, Matrix session, DOM, or storage. The parent uses
          contentWindow ONLY to postMessage (Back/theme) and to identity-check the
          `ready` reply; it never reads the iframe's document/location/history.
          DEPLOY NOTE: the forge origin must allow the app origin to frame it — the
          gateway sets `Content-Security-Policy: frame-ancestors <app-origin>` and
          strips upstream X-Frame-Options on every response.
        */}
        <iframe
          ref={iframeRef}
          title="Git"
          src={urlFor(FORGE_HOME_PATH)}
          className="min-h-0 w-full flex-1 border-0"
        />
      </div>
    );
  }
  if (failed) {
    return (
      <div
        className="flex min-h-0 flex-1 items-center justify-center p-8 text-center text-sm text-danger"
        role="alert"
      >
        Could not connect to the forge{errorMessage !== undefined ? `: ${errorMessage}` : "."}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-center text-sm text-fg-muted">
      Connecting to the forge…
    </div>
  );
}
