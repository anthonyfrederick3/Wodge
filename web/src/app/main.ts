// The app's single entry point. It runs once; the router then swaps pages
// underneath it, so keys, connection and caches survive navigation.

import { api } from '../lib/api';
import { boot, onLock, onUnlock, session, watchSession } from '../lib/session';
import { gateHolds, initGate, renderGate } from './gate';
import { defineCore } from './rux';
import { catchUp, services, startServices, stopServices } from './services';
import { applyRoot, go, initShell, noteTitle, resetIdle, syncShell } from './shell';
import { toast } from './ui';

defineCore();

type Page = { mount: (root: HTMLElement) => () => void };

const pages: Record<string, () => Promise<Page>> = {
  vault: () => import('./pages/vault'),
  files: () => import('./pages/files'),
  messages: () => import('./pages/messages'),
  forge: () => import('./pages/forge'),
  settings: () => import('./pages/settings'),
  get: () => import('./pages/get'),
};

/** Pages that work without an account. */
const OPEN = new Set(['get', 'none']);

let mounted: { root: HTMLElement; cleanup: () => void } | null = null;
let loading: HTMLElement | null = null;

const showApp = (): boolean => session.phase === 'ready' && !gateHolds() && services() !== null;

function unmount(): void {
  mounted?.cleanup();
  mounted = null;
}

async function route(): Promise<void> {
  const root = document.querySelector<HTMLElement>('main[data-page]');
  const name = root?.dataset.page ?? 'none';
  const allowed = (): boolean => OPEN.has(name) || showApp();
  if (mounted && (mounted.root !== root || !allowed())) unmount();
  if (!root || mounted || loading === root || !pages[name] || !allowed()) return;
  loading = root;
  try {
    const page = await pages[name]();
    // The code may arrive after the person moved on, or after the account locked.
    if (document.querySelector('main[data-page]') !== root || !allowed() || mounted) return;
    mounted = { root, cleanup: page.mount(root) };
  } finally {
    if (loading === root) loading = null;
  }
}

function sync(): void {
  // Until the first answer, keep whichever skeleton the page was drawn with.
  if (session.phase !== 'starting') {
    const app = showApp();
    applyRoot(app ? 'app' : 'gate');
    try {
      if (app) localStorage.setItem('astronote-unlocked', '1');
      else localStorage.removeItem('astronote-unlocked');
    } catch {
      // Only a hint for the next load.
    }
  }
  renderGate();
  syncShell();
  void route();
}

// ------------------------------------------------------- account services

let lastUnread = 0;

onUnlock((u) => {
  const s = startServices(u);
  resetIdle();
  lastUnread = 0;
  s.chat.watch((what) => {
    if (what === 'thread') return;
    syncShell();
    // A message for a conversation that is not on screen.
    const unread = s.chat.unreadTotal();
    if (what === 'contacts' && unread > lastUnread && s.chat.synced) {
      const from = s.chat.list().find((c) => c.unread > 0 && c.last && !c.last.out);
      if (from && !(document.hasFocus() && s.chat.threadPeer === from.uid)) {
        toast(`${from.displayName}: ${from.last!.text}`, { action: { label: 'Open', run: () => go('/messages/', from.uid) } });
      }
    }
    lastUnread = unread;
  });
});

onLock(() => {
  unmount();
  stopServices();
});

// ------------------------------------------------------------------ start

initShell();
let forgeEnabled = false;
function syncForgeNav(): void {
  for (const link of document.querySelectorAll<HTMLAnchorElement>('[data-nav="forge"]')) {
    link.hidden = !forgeEnabled;
  }
}
void api<{ enabled: boolean }>('GET', '/forge/config', undefined, { token: null })
  .then(({ enabled }) => {
    forgeEnabled = enabled;
    syncForgeNav();
  })
  .catch(() => {});
initGate(document.getElementById('gate')!, sync);
watchSession(sync);

document.addEventListener('astro:before-swap', unmount);
document.addEventListener('astro:after-swap', () => applyRoot());
document.addEventListener('astro:page-load', () => {
  syncForgeNav();
  noteTitle();
  sync();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') catchUp();
});
window.addEventListener('online', catchUp);

void boot().then(() => {
  sync();
  // Fetch the other sections' code while nothing else is going on, so the
  // first visit to each is as fast as the second.
  const idle = (window as { requestIdleCallback?: (fn: () => void) => void }).requestIdleCallback ?? ((fn: () => void) => setTimeout(fn, 600));
  idle(() => {
    for (const load of Object.values(pages)) void load().catch(() => {});
  });
});
sync();
