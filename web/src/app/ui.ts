// Small pieces every screen uses: toasts, dialogs, clipboard, formatting.

import { type TemplateResult, html, nothing, render } from 'lit-html';

// ------------------------------------------------------------ formatting

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const i = Math.min(UNITS.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${UNITS[i]}`;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
const shortDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const longDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const DAY = 86_400_000;
const startOfDay = (ts: number): number => new Date(ts).setHours(0, 0, 0, 0);

export const fmtClock = (ts: number): string => clock.format(ts);
export const fmtFull = (ts: number): string => fullDate.format(ts);

/** "Today", "Yesterday", a weekday within the last week, otherwise a date. */
export function fmtDay(ts: number): string {
  const days = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / DAY);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return weekday.format(ts);
  return new Date(ts).getFullYear() === new Date().getFullYear() ? shortDate.format(ts) : longDate.format(ts);
}

/** A compact time for list rows: the clock today, the day otherwise. */
export function fmtShort(ts: number): string {
  return startOfDay(ts) === startOfDay(Date.now()) ? fmtClock(ts) : fmtDay(ts);
}

/** How long ago, in words. */
export function fmtAgo(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < DAY / 1000) return `${Math.round(s / 3600)} h ago`;
  return fmtDay(ts) === 'Yesterday' ? 'yesterday' : fmtDay(ts);
}

/** Time left until `ts`, in words. */
export function fmtLeft(ts: number): string {
  const s = (ts - Date.now()) / 1000;
  if (s <= 0) return 'expired';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min left`;
  if (s < DAY / 1000) return `${Math.round(s / 3600)} h left`;
  return `${Math.round(s / (DAY / 1000))} days left`;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const text = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] ?? '?').slice(0, 2);
  return text.toUpperCase();
}

export function fileIcon(name: string, type: string): string {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'movie';
  if (type.startsWith('audio/')) return 'audiotrack';
  if (type === 'application/pdf' || type.startsWith('text/') || ['doc', 'docx', 'md', 'rtf', 'odt'].includes(ext)) return 'description';
  if (['zip', 'gz', 'tar', '7z', 'rar', 'zst', 'bz2', 'xz'].includes(ext)) return 'archive';
  return 'insert-drive-file';
}

// ---------------------------------------------------------------- render

/** Coalesce many state changes in one task into a single render. */
export function batched(fn: () => void): () => void {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      fn();
    });
  };
}

/** Is the person typing into a field? Shortcuts made of plain letters must stay out of the way. */
export function typing(e: Event): boolean {
  const t = e.composedPath()[0] as HTMLElement | undefined;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** Ctrl on most keyboards, Command on a Mac. */
export const mod = (e: KeyboardEvent | MouseEvent): boolean => (isMac ? e.metaKey : e.ctrlKey);

/**
 * Data for an Astro segmented button. The component picks its selection from
 * the `selected` flags when it connects, so the flags have to be right.
 */
const segmentCache = new Map<string, { label: string; selected: boolean }[]>();
export function segments(labels: string[], selected: string): { label: string; selected: boolean }[] {
  const key = `${labels.join('|')}=${selected}`;
  let data = segmentCache.get(key);
  if (!data) segmentCache.set(key, (data = labels.map((label) => ({ label, selected: label === selected }))));
  // The component flips the flags itself on a click; put them back.
  for (const d of data) d.selected = d.label === selected;
  return data;
}

/** Run `fn` when Enter is pressed in a one-line field. Astro inputs do not submit a form by themselves. */
export function onEnter(fn: () => void): (e: KeyboardEvent) => void {
  return (e) => {
    if (e.key !== 'Enter' || e.isComposing || (e.composedPath()[0] as HTMLElement | undefined)?.tagName !== 'INPUT') return;
    e.preventDefault();
    fn();
  };
}

/** The text of a field-like element, whether it is a native input or an Astro one. */
export const valueOf = (e: Event): string => String((e.target as { value?: unknown }).value ?? '');

// ---------------------------------------------------------------- toasts

export type Status = 'normal' | 'standby' | 'caution' | 'serious' | 'critical' | 'off';

export interface ToastOptions {
  status?: Status;
  /** One follow-up, such as Undo. */
  action?: { label: string; run: () => void };
  seconds?: number;
}

export function toast(message: string, opts: ToastOptions = {}): void {
  const stack = document.querySelector('rux-toast-stack');
  if (!stack) return;
  const el = document.createElement('rux-toast') as HTMLElement & { closeAfter: number; status?: Status };
  // Astro accepts 2 to 10 seconds; an action gets the longest.
  el.closeAfter = Math.min(10, Math.max(2, opts.seconds ?? (opts.action ? 9 : 4))) * 1000;
  if (opts.status) el.status = opts.status;
  const body = document.createElement('div');
  body.className = 'toast-body';
  const text = document.createElement('span');
  text.textContent = message;
  body.append(text);
  if (opts.action) {
    const action = opts.action;
    const button = document.createElement('rux-button');
    button.setAttribute('size', 'small');
    button.setAttribute('secondary', '');
    button.textContent = action.label;
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      el.remove();
      action.run();
    });
    body.append(button);
  }
  el.append(body);
  // Three at most, so a burst cannot cover the page.
  while (stack.children.length >= 3) stack.lastElementChild?.remove();
  stack.prepend(el);
}

/** Report a failure in words a person can act on. */
export function fail(message: string): void {
  toast(message, { status: 'critical', seconds: 7 });
}

// --------------------------------------------------------------- dialogs

type RuxDialog = HTMLElement & { open: boolean; header?: string; message?: string; confirmText: string; denyText: string; clickToClose: boolean };

const dialogHost = (): HTMLElement => document.getElementById('dialogs') ?? document.body;

export interface ConfirmOptions {
  title: string;
  message: string;
  confirm: string;
  deny?: string;
}

/** Ask before something that cannot be undone. Everything else gets an Undo toast instead. */
export function confirm(opts: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const d = document.createElement('rux-dialog') as RuxDialog;
    d.header = opts.title;
    d.message = opts.message;
    d.confirmText = opts.confirm;
    d.denyText = opts.deny ?? 'Cancel';
    d.addEventListener(
      'ruxdialogclosed',
      (e) => {
        resolve((e as CustomEvent).detail === true);
        d.remove();
      },
      { once: true },
    );
    dialogHost().append(d);
    d.open = true;
  });
}

export interface DialogHandle {
  /** Draw the dialog again after its state changed. */
  update(): void;
  close(): void;
  closed: Promise<void>;
}

/**
 * Open a dialog with custom content. `view` returns elements for the dialog's
 * `header`, default and `footer` slots.
 */
export function openDialog(view: (close: () => void) => TemplateResult): DialogHandle {
  const d = document.createElement('rux-dialog') as RuxDialog;
  d.clickToClose = true;
  let done!: () => void;
  const closed = new Promise<void>((r) => (done = r));
  let open = true;
  const finish = () => {
    if (!open) return;
    open = false;
    render(nothing, d);
    d.remove();
    done();
  };
  const close = () => {
    d.open = false;
    finish();
  };
  const update = () => {
    if (open) render(view(close), d);
  };
  // Astro's dialog only handles Escape when it draws its own buttons.
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  };
  d.addEventListener('ruxdialogclosed', finish);
  d.addEventListener('keydown', keys);
  window.addEventListener('keydown', keys, { capture: true });
  void closed.then(() => window.removeEventListener('keydown', keys, { capture: true }));
  dialogHost().append(d);
  update();
  d.open = true;
  return { update, close, closed };
}

// ------------------------------------------------------------- clipboard

let clearTimer: ReturnType<typeof setTimeout> | null = null;
let clearOnFocus = false;

function clearClipboard(): void {
  navigator.clipboard.writeText('').then(
    () => (clearOnFocus = false),
    () => (clearOnFocus = true), // The page was in the background; try again when it is not.
  );
}

if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => {
    if (clearOnFocus) clearClipboard();
  });
}

/** Copy text. A secret is removed from the clipboard again after half a minute. */
export async function copy(text: string, what: string, secret = false): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // The browser refused (no permission, or the page is not focused): show it to copy by hand.
    openDialog(
      (close) => html`
        <span slot="header">Copy the ${what.toLowerCase()}</span>
        <div class="dialog-body" style="user-select:text">
          <p>This browser did not allow copying. Select the text below and copy it.</p>
          <div class="keybox">${text}</div>
        </div>
        <div slot="footer" class="dialog-foot"><rux-button @click=${close}>Done</rux-button></div>
      `,
    );
    return;
  }
  if (clearTimer) clearTimeout(clearTimer);
  clearTimer = null;
  if (secret) {
    clearTimer = setTimeout(clearClipboard, 30_000);
    toast(`${what} copied. The clipboard is cleared in 30 seconds.`);
  } else {
    toast(`${what} copied.`);
  }
}

/** Offer text as a file download, for keys that must be stored outside the browser. */
export function saveText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** Focus an Astro input (its real field is inside the component) or any other element. */
export function focusField(el: Element | null | undefined, tries = 30): void {
  if (!el) return;
  if (!el.tagName.startsWith('RUX-')) {
    (el as HTMLElement).focus();
    return;
  }
  // An Astro UXDS field draws its inner control a moment after it is added
  // to the page, so a field that was just rendered is retried until it exists.
  const inner = el.shadowRoot?.querySelector<HTMLElement>('input, textarea, select');
  if (inner) inner.focus();
  else if (tries > 0) requestAnimationFrame(() => focusField(el, tries - 1));
}
