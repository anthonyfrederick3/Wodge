// The app's single entry point. It runs once; the router then swaps pages
// underneath it, so keys, connection and caches survive navigation.

import { loadRuntimeConfig } from '../lib/config';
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
  settings: () => import('./pages/settings'),
  get: () => import('./pages/get'),
};

/** Pages that work without an account. */
const OPEN = new Set(['get', 'none']);

let mounted: { root: HTMLElement; cleanup: () => void } | null = null;
let loading: HTMLElement | null = null;
let configLoaded = false;

const showApp = (): boolean => session.phase === 'ready' && !gateHolds() && services() !== null;

function unmount(): void {
  mounted?.cleanup();
  mounted = null;
}

async function route(): Promise<void> {
  const root = document.querySelector<HTMLElement>('main[data-page]');
  const name = root?.dataset.page ?? 'none';
  // Pages without an account (a shared-link download) do not use the runtime
  // config, so they neither wait for it nor fail when it cannot load.
  if (!configLoaded && !OPEN.has(name)) return;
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
initGate(document.getElementById('gate')!, sync);
watchSession(sync);

document.addEventListener('astro:before-swap', unmount);
document.addEventListener('astro:after-swap', () => applyRoot());
document.addEventListener('astro:page-load', () => {
  noteTitle();
  sync();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') catchUp();
});
window.addEventListener('online', catchUp);

async function start(): Promise<void> {
  try {
    await loadRuntimeConfig();
    configLoaded = true;
  } catch {
    // A public page keeps working; only the account side needs the config.
    if (document.body.classList.contains('is-public')) return;
    applyRoot('gate');
    const root = document.getElementById('gate')!;
    const message = document.createElement('p');
    message.setAttribute('role', 'alert');
    message.textContent = 'Could not load the server configuration. Check your connection and reload.';
    const card = document.createElement('div');
    card.className = 'gate-card';
    card.append(message);
    root.replaceChildren(card);
    return;
  }
  await boot();
  sync();
  // Fetch the other sections' code while nothing else is going on, so the
  // first visit to each is as fast as the second.
  const idle = (window as { requestIdleCallback?: (fn: () => void) => void }).requestIdleCallback ?? ((fn: () => void) => setTimeout(fn, 600));
  idle(() => {
    for (const load of Object.values(pages)) void load().catch(() => {});
  });
}
void start();
sync();
