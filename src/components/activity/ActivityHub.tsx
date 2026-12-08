import { useCallback, useEffect, useRef, useState } from "react";
import { useForgeSession } from "../../hooks/activity/useForgeSession";
import { useRuntimeConfig } from "../../lib/config-context";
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
 * The Activity hub — the Buzz-style workspace surface that opens in the main pane
 * from the "Activity" entry above the Home conversation list. It hosts
 * cross-workspace activities; the first is Git (Forgejo). When the forge tier is
 * deployed (`config.forgeEnabled`) it embeds the forge, gated on establishing the
 * gateway session first; otherwise it shows a "not connected" placeholder.
 * Rendered in place of a conversation, so it carries its own mobile "Back".
 */
export function ActivityHub({ onBack }: { onBack: () => void }) {
  const config = useRuntimeConfig();
  const forge = useForgeSession(config.forgeEnabled);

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

      {config.forgeEnabled ? (
        <GitSurface
          established={forge.data !== undefined}
          failed={forge.isError}
          errorMessage={forge.error instanceof Error ? forge.error.message : undefined}
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <p className="max-w-prose text-sm text-fg-muted">
            Workspace activity and integrations live here. Git (Forgejo) will appear below once it
            is connected.
          </p>
          <section aria-label="Git" className="mt-4 rounded-lg border border-border p-4">
            <h2 className="text-sm font-semibold">Git</h2>
            <p className="mt-1 text-sm text-fg-muted">
              Forgejo is not connected yet — this is where repositories and activity will show.
            </p>
          </section>
        </div>
      )}
    </div>
  );
}

/**
 * The app's native Git navigation. Forgejo's own global chrome is hidden (see
 * forgejo/custom/templates/custom/header.tmpl), so these entries — plus Back —
 * are how you move around the embedded forge. Each drives the iframe to a
 * per-user Forgejo route; repo-level tabs (Code / Issues / …) still live inside
 * the forge and take over once you open a repo.
 */
const GIT_NAV: ReadonlyArray<{ key: string; label: string; path: string; icon: ReactNode }> = [
  { key: "home", label: "Dashboard", path: "/forge/", icon: <HomeIcon /> },
  { key: "issues", label: "Issues", path: "/forge/issues", icon: <IssueIcon /> },
  { key: "pulls", label: "Pull requests", path: "/forge/pulls", icon: <PullRequestIcon /> },
  { key: "new", label: "New repository", path: "/forge/repo/create", icon: <PlusIcon /> },
];

const FORGE_HOME = "/forge/";

function GitSurface({
  established,
  failed,
  errorMessage,
}: {
  established: boolean;
  failed: boolean;
  errorMessage?: string | undefined;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const { resolved } = useTheme();
  // Which nav section is highlighted. In-forge navigation (opening a repo)
  // diverges from this without updating it — that's fine; it just marks the tab.
  const [active, setActive] = useState<string>("home");

  // Drive the embedded forge's location directly so a nav click ALWAYS
  // navigates — even to the page it's already on. In-forge navigation diverges
  // from `active`, so tapping "Dashboard" from deep inside a repo must actually
  // go home, not no-op. Same-origin lets us set location; if the forge followed
  // an off-origin link (reading location throws), fall back to the src
  // attribute, which also gets the user unstuck.
  const navigate = useCallback((path: string) => {
    const frame = iframeRef.current;
    if (!frame) return;
    try {
      if (frame.contentWindow) {
        frame.contentWindow.location.assign(path);
        return;
      }
    } catch {
      /* cross-origin — fall through to the attribute */
    }
    frame.src = path;
  }, []);

  // Keep the embedded forge's colour scheme locked to the app's. Forgejo's CSS
  // (forgejo/custom/templates/custom/header.tmpl) already follows
  // prefers-color-scheme, so in the app's "system" mode we add nothing and get
  // no flash; only when the app PINS a theme against the OS do we force it on
  // the iframe's <html>. Same-origin, so we can reach the document; re-applied
  // on every load (each in-forge navigation is a fresh document) and whenever
  // the app or OS theme changes.
  const applyForgeTheme = useCallback(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return;
    try {
      const osDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
      const pinned = resolved !== (osDark ? "dark" : "light");
      const html = doc.documentElement;
      html.classList.toggle("chat-force-dark", pinned && resolved === "dark");
      html.classList.toggle("chat-force-light", pinned && resolved === "light");
    } catch {
      /* the forge followed an off-origin link — not ours to theme */
    }
  }, [resolved]);

  useEffect(() => {
    applyForgeTheme();
    const mql = window.matchMedia?.("(prefers-color-scheme: dark)");
    mql?.addEventListener("change", applyForgeTheme);
    return () => mql?.removeEventListener("change", applyForgeTheme);
  }, [applyForgeTheme]);

  // A real "browser Back" for the embed. Forgejo is SAME-ORIGIN, so we can drive
  // its own history directly — the fix for getting stuck on a page (e.g. an
  // in-forge link) with no browser chrome to escape. If the forge ever followed
  // an off-origin link, reading its history throws (cross-origin); we fall back
  // to resetting to the active section, which still gets the user unstuck.
  function goBack() {
    const frame = iframeRef.current;
    if (!frame) return;
    try {
      frame.contentWindow?.history.back();
    } catch {
      navigate(GIT_NAV.find((item) => item.key === active)?.path ?? FORGE_HOME);
    }
  }

  // Render the iframe once the session has EVER been established: a later
  // background-renewal error must not tear down a live forge (would drop unsaved
  // Forgejo work). Errors/spinner only apply before the first success.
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
          Forgejo is embedded SAME-ORIGIN under /forge so the browser carries the
          gateway's HttpOnly ticket cookie on its sub-requests. Consequence:
          Forgejo runs in the app's origin, so it is a TRUSTED surface (a Forgejo
          XSS would be app-origin XSS) — keep it patched; isolating it on a
          separate origin is a future hardening. A `sandbox` here would be
          ineffective (Forgejo needs allow-scripts + allow-same-origin, which
          together restore full access) — and would also break goBack()'s
          same-origin history access.
          DEPLOY NOTE: the server serving /forge must allow SAME-ORIGIN framing
          (X-Frame-Options: SAMEORIGIN, CSP `frame-ancestors 'self'`) — the app's
          global DENY / `frame-ancestors 'none'` would otherwise block this iframe.
        */}
        <iframe
          ref={iframeRef}
          title="Git"
          src={FORGE_HOME}
          onLoad={applyForgeTheme}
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
