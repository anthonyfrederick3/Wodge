// The parts of the page that stay put: status bar, section tabs, theme,
// lock, the search-everything palette and the idle timer.

import { navigate } from 'astro:transitions/client';
import { html, nothing, render } from 'lit-html';
import type { LinkState } from '../lib/messaging';
import { lock, session } from '../lib/session';
import { services } from './services';
import { type Status, focusField, isMac, mod, typing, valueOf } from './ui';

// ----------------------------------------------------------------- theme

export type ThemeChoice = 'system' | 'dark' | 'light';
const THEME_KEY = 'astronote-theme';

export function themeChoice(): ThemeChoice {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return stored === 'dark' || stored === 'light' ? stored : 'system';
  } catch {
    return 'system';
  }
}

function resolvedTheme(): 'dark' | 'light' {
  const choice = themeChoice();
  if (choice !== 'system') return choice;
  return matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function setTheme(choice: ThemeChoice): void {
  try {
    if (choice === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Private mode: the choice lasts until the tab closes.
  }
  applyTheme();
}

function applyTheme(): void {
  const light = resolvedTheme() === 'light';
  document.documentElement.classList.toggle('light-theme', light);
  const button = document.getElementById('toggle-theme');
  // The icon shows what a click switches to.
  button?.setAttribute('icon', light ? 'brightness-4' : 'brightness-7');
}

let view: 'app' | 'gate' | null = null;

/**
 * Put the theme and the app-or-gate switch on <html>. Navigation replaces the
 * root element's attributes with the incoming page's, so this runs after
 * every swap as well.
 */
export function applyRoot(next?: 'app' | 'gate'): void {
  if (next) view = next;
  if (view) document.documentElement.dataset.view = view;
  applyTheme();
}

// ------------------------------------------------------------ navigation

/** Go to a section, optionally with an instruction for it after the "#". */
export function go(path: string, hash = ''): void {
  if (location.pathname === path) {
    if (hash) history.replaceState(history.state, '', `${path}#${hash}`);
    window.dispatchEvent(new Event('astronote:intent'));
  } else {
    void navigate(hash ? `${path}#${hash}` : path);
  }
}

/** Keep the open thing in the address bar without adding history entries. */
export function setHash(hash: string): void {
  const url = hash ? `${location.pathname}#${hash}` : location.pathname;
  if (location.pathname + location.hash !== url) history.replaceState(history.state, '', url);
}

// ------------------------------------------------------------ status bar

const PHASE: Record<string, [label: string, color: string]> = {
  starting: ['', 'tag1'],
  offline: ['Offline', 'tag4'],
  setup: ['Setup', 'tag2'],
  sealed: ['Sealed', 'tag4'],
  'signed-out': ['Locked', 'tag2'],
  ready: ['Unlocked', 'tag1'],
};

const LINK: Record<LinkState, [status: Status, label: string, title: string]> = {
  online: ['normal', 'Live', 'Connected. Messages and changes arrive as they happen.'],
  connecting: ['standby', 'Connecting', 'Connecting to the server.'],
  offline: ['serious', 'Offline', 'No live connection. Sending still works when the server can be reached.'],
  passive: ['standby', 'Live in another tab', 'Another tab of this browser receives messages. Click to receive them here.'],
};

let baseTitle = '';

export function noteTitle(): void {
  baseTitle = document.title.replace(/^\(\d+\+?\)\s*/, '');
}

export function syncShell(): void {
  const bar = document.querySelector('rux-global-status-bar') as (HTMLElement & Record<string, unknown>) | null;
  const u = session.unlocked;
  if (bar) {
    const [label, color] = PHASE[session.phase] ?? PHASE.starting;
    bar.appState = label;
    bar.appStateColor = color;
    bar.username = u && session.phase === 'ready' ? u.me.displayName || u.me.username : '';
  }

  const here = location.pathname.replace(/\/+$/, '') || '/';
  for (const a of document.querySelectorAll<HTMLAnchorElement>('[data-nav]')) {
    const target = (a.getAttribute('href') ?? '').replace(/\/+$/, '') || '/';
    if (target === here) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }

  const chat = services()?.chat;
  const unread = chat?.unreadTotal() ?? 0;
  for (const badge of document.querySelectorAll<HTMLElement>('[data-unread]')) {
    badge.hidden = unread === 0;
    badge.textContent = unread > 99 ? '99+' : String(unread);
    badge.setAttribute('aria-label', `${unread} unread`);
  }
  if (!baseTitle) noteTitle();
  const title = unread ? `(${unread > 99 ? '99+' : unread}) ${baseTitle}` : baseTitle;
  if (document.title !== title) document.title = title;

  const link = document.getElementById('link-state') as HTMLButtonElement | null;
  if (link) {
    link.hidden = !chat;
    if (chat) {
      const [status, label, title] = LINK[chat.link];
      link.querySelector('rux-status')?.setAttribute('status', status);
      link.querySelector('span')!.textContent = label;
      link.title = title;
      link.setAttribute('aria-label', `${label}. ${title}`);
      if (chat.link === 'passive') link.dataset.action = 'take-over';
      else delete link.dataset.action;
    }
  }
}

// --------------------------------------------------------------- palette

interface Entry {
  icon: string;
  label: string;
  sub: string;
  kind: string;
  hay: string;
  run: () => void;
}

const palette = { query: '', cursor: 0, results: [] as Entry[], all: [] as Entry[] };

function command(icon: string, label: string, run: () => void, words = ''): Entry {
  return { icon, label, sub: '', kind: 'Action', hay: `${label} ${words}`.toLowerCase(), run };
}

function collect(): Entry[] {
  const out: Entry[] = [
    command('vpn-key', 'New login', () => go('/', 'new-login'), 'add password create'),
    command('description', 'New note', () => go('/', 'new-note'), 'add create'),
    command('lock', 'New secret', () => go('/', 'new-secret'), 'add create api key token'),
    command('cloud-upload', 'Upload files', () => go('/files/', 'upload'), 'add send share'),
    command('person-add', 'New conversation', () => go('/messages/', 'new'), 'add contact message chat'),
    command('vpn-key', 'Go to Vault', () => go('/'), 'passwords'),
    command('folder', 'Go to Files', () => go('/files/')),
    command('chat', 'Go to Messages', () => go('/messages/'), 'chat'),
    command('settings', 'Go to Settings', () => go('/settings/'), 'preferences account devices'),
    command('brightness-4', 'Switch theme', () => setTheme(resolvedTheme() === 'light' ? 'dark' : 'light'), 'dark light appearance'),
    command('lock', 'Lock now', () => void lock(), 'sign out log out'),
  ];
  const s = services();
  if (!s) return out;
  const icons = { login: 'vpn-key', note: 'description', secret: 'lock' } as const;
  for (const item of s.vault.list()) {
    out.push({
      icon: icons[item.data.type],
      label: item.data.title || 'Untitled',
      sub: item.data.username ?? '',
      kind: 'Vault',
      hay: item.haystack,
      run: () => go('/', item.id),
    });
  }
  for (const c of s.chat.list()) {
    out.push({
      icon: 'person',
      label: c.displayName,
      sub: `@${c.username}`,
      kind: 'Conversation',
      hay: `${c.displayName} ${c.username}`.toLowerCase(),
      run: () => go('/messages/', c.uid),
    });
  }
  for (const f of s.files.entries) {
    out.push({ icon: 'insert-drive-file', label: f.name, sub: '', kind: 'File', hay: f.name.toLowerCase(), run: () => go('/files/', `file-${f.id}`) });
  }
  return out;
}

function search(): void {
  const words = palette.query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = words.length ? palette.all.filter((e) => words.every((w) => e.hay.includes(w))) : palette.all.filter((e) => e.kind === 'Action');
  if (words.length) {
    const first = words[0];
    const rank = (e: Entry) => (e.label.toLowerCase().startsWith(first) ? 0 : e.label.toLowerCase().includes(first) ? 1 : 2);
    hits.sort((a, b) => rank(a) - rank(b));
  }
  palette.results = hits.slice(0, 40);
  palette.cursor = 0;
}

function drawPalette(): void {
  const dialog = document.getElementById('palette') as HTMLDialogElement | null;
  if (!dialog) return;
  const pick = (e: Entry) => {
    dialog.close();
    e.run();
  };
  render(
    html`<div class="palette-input">
        <rux-input
          type="search"
          placeholder="Search items, files and people, or type a command"
          aria-label="Search everything"
          .value=${palette.query}
          @ruxinput=${(e: Event) => {
            palette.query = valueOf(e);
            search();
            drawPalette();
          }}
        ></rux-input>
      </div>
      ${palette.results.length
        ? html`<ul class="palette-list" role="listbox" aria-label="Results">
            ${palette.results.map(
              (e, i) =>
                html`<li
                  role="option"
                  aria-selected=${i === palette.cursor}
                  @click=${() => pick(e)}
                  @pointermove=${() => {
                    if (palette.cursor !== i) {
                      palette.cursor = i;
                      drawPalette();
                    }
                  }}
                >
                  <rux-icon icon=${e.icon} size="1.25rem"></rux-icon>
                  <span class="ellipsis">${e.label} ${e.sub ? html`<span class="muted small">${e.sub}</span>` : nothing}</span>
                  <span class="kind">${e.kind}</span>
                </li>`,
            )}
          </ul>`
        : html`<p class="palette-empty">Nothing matches “${palette.query}”.</p>`}`,
    dialog,
  );
}

export function openPalette(): void {
  const dialog = document.getElementById('palette') as HTMLDialogElement | null;
  if (!dialog || dialog.open || view !== 'app') return;
  palette.query = '';
  palette.all = collect();
  search();
  drawPalette();
  dialog.showModal();
  focusField(dialog.querySelector('rux-input'));
}

function paletteKeys(e: KeyboardEvent): void {
  const dialog = e.currentTarget as HTMLDialogElement;
  const move = (by: number) => {
    const n = palette.results.length;
    if (!n) return;
    palette.cursor = (palette.cursor + by + n) % n;
    drawPalette();
    dialog.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  };
  if (e.key === 'ArrowDown') move(1);
  else if (e.key === 'ArrowUp') move(-1);
  else if (e.key === 'Enter' && !e.isComposing) {
    const hit = palette.results[palette.cursor];
    if (hit) {
      dialog.close();
      hit.run();
    }
  } else return;
  e.preventDefault();
}

// ------------------------------------------------------------- idle lock

const ACTIVITY_KEY = 'astronote-activity';
let lastActivity = Date.now();
let lastShared = 0;

function noteActivity(): void {
  lastActivity = Date.now();
  // Other tabs of this browser count too; tell them, but not on every key.
  if (lastActivity - lastShared > 15_000) {
    lastShared = lastActivity;
    try {
      localStorage.setItem(ACTIVITY_KEY, String(lastActivity));
    } catch {
      // Without storage each tab keeps its own timer.
    }
  }
}

function checkIdle(): void {
  const minutes = session.prefs.autoLockMinutes;
  if (!minutes || !session.unlocked) return;
  let shared = 0;
  try {
    shared = Number(localStorage.getItem(ACTIVITY_KEY)) || 0;
  } catch {
    // See above.
  }
  if (Date.now() - Math.max(lastActivity, shared) > minutes * 60_000) {
    void lock(`Locked after ${minutes} minutes without activity.`);
  }
}

export function resetIdle(): void {
  lastShared = 0;
  noteActivity();
}

// ------------------------------------------------------------------ init

export function initShell(): void {
  for (const el of document.querySelectorAll('[data-mod-key]')) el.textContent = isMac ? '⌘K' : 'Ctrl K';

  document.getElementById('toggle-theme')?.addEventListener('click', () => setTheme(resolvedTheme() === 'light' ? 'dark' : 'light'));
  document.getElementById('lock-now')?.addEventListener('click', () => void lock());
  document.getElementById('open-palette')?.addEventListener('click', openPalette);
  document.getElementById('link-state')?.addEventListener('click', (e) => {
    if ((e.currentTarget as HTMLElement).dataset.action) void services()?.chat.takeOver();
  });
  document.getElementById('palette')?.addEventListener('keydown', paletteKeys);
  // A click on the dimmed area around the palette closes it.
  document.getElementById('palette')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) (e.currentTarget as HTMLDialogElement).close();
  });
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);

  window.addEventListener('keydown', (e) => {
    if (mod(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openPalette();
      return;
    }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !typing(e) && view === 'app') {
      const field = document.querySelector('main [data-search]');
      if (field) {
        e.preventDefault();
        focusField(field);
      }
    }
  });

  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) {
    window.addEventListener(type, noteActivity, { passive: true, capture: true });
  }
  setInterval(checkIdle, 20_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkIdle();
  });
  applyTheme();
}
