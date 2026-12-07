// The three data services of an unlocked account. They exist exactly as long
// as the keys do: created on unlock, dropped on lock.

import { Files, warmFiles } from '../lib/files';
import { Messenger } from '../lib/messaging';
import type { Unlocked } from '../lib/session';
import { Vault } from '../lib/vault';

export interface Services {
  u: Unlocked;
  vault: Vault;
  files: Files;
  chat: Messenger;
}

let current: Services | null = null;
const deviceListeners = new Set<() => void>();

export const services = (): Services | null => current;

/** Called when another browser was added to or removed from this account. */
export function onDevicesChanged(fn: () => void): () => void {
  deviceListeners.add(fn);
  return () => deviceListeners.delete(fn);
}

export function startServices(u: Unlocked): Services {
  const s: Services = { u, vault: new Vault(u), files: new Files(u), chat: new Messenger(u) };
  current = s;
  const quiet = () => {};
  // What this browser already holds is shown first; the network catches up.
  void s.vault.load().then(() => s.vault.sync()).catch(quiet);
  void s.files.load().then(() => s.files.refresh()).catch(quiet);
  void s.chat.start().catch(quiet);
  // Another browser of this account changed something: fetch it now.
  s.chat.onPush((kind) => {
    if (kind === 'vault') void s.vault.sync().catch(quiet);
    else if (kind === 'files') void s.files.refresh().catch(quiet);
    else for (const fn of deviceListeners) fn();
  });
  // Coming back online, or back to the tab, is a good moment to catch up.
  const idle = (globalThis as { requestIdleCallback?: (fn: () => void) => void }).requestIdleCallback ?? ((fn: () => void) => setTimeout(fn, 300));
  idle(() => warmFiles());
  return s;
}

export function stopServices(): void {
  current?.chat.stop();
  current = null;
}

/** Pull anything that changed while the tab was away or offline. */
export function catchUp(): void {
  const s = current;
  if (!s) return;
  void s.vault.sync().catch(() => {});
  void s.files.refresh().catch(() => {});
}
