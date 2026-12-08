// The client contract: everything the UI can ask of the backend, and every
// live update it can receive. The UI uses nothing else.
//
//   web.ts      the real thing: browser crypto and storage, HTTP, WebSocket
//   memory.ts   no server, no crypto, no storage; for UI tests
//
// tests/contract.test.ts runs one suite against each implementation. To add a
// feature: add it here, implement it in both, and cover it there.
//
// State such as `vault.items` or `messaging.thread` is read synchronously and
// is always current; the matching event says when to look again.

import type { Bytes } from '../lib/bytes';
import type { Wire } from './wire';

// ---------------------------------------------------------------- identity

export type Health = Wire<'Health'>;

export interface Me {
  uid: string;
  username: string;
  displayName: string;
  accountPub: string;
  deviceId: string;
}

/**
 * starting    nothing known yet
 * offline     the server cannot be reached and nothing is unlocked
 * setup       the server has never been initialised
 * sealed      the server holds no keys until an operator unseals it
 * signed-out  ready for sign-in
 * ready       unlocked
 */
export type Phase = 'starting' | 'offline' | 'setup' | 'sealed' | 'signed-out' | 'ready';

export interface Prefs {
  /** Lock after this many idle minutes; 0 never locks. */
  autoLockMinutes: number;
}

export interface SignUpInput {
  username: string;
  displayName: string;
  /** Left out where only organization sign-in is enabled. */
  passphrase?: string;
  /** From verifyWithProvider(). */
  oidcGrant?: string;
  /** From an admin, to replace an account whose secrets were lost. */
  enrollmentCode?: string;
}

/** Keys exist only in this browser until enroll() creates the account. */
export interface PreparedSignUp {
  recoveryKey: string;
  enroll(): Promise<void>;
}

/** Proof of an organization sign-in. `username` is null for someone new. */
export interface ProviderGrant {
  grant: string;
  username: string | null;
}

export interface DeviceInfo {
  id: string;
  label: string;
  created: number;
  lastSeen: number;
  current: boolean;
}

export interface ActivityEntry {
  n: number;
  ts: number;
  kind: string;
  detail: Record<string, unknown>;
}

export interface Activity {
  /** Newest first. */
  entries: ActivityEntry[];
  /** How many entries the log holds, including ones not returned. */
  count: number;
  /** False if the log was tampered with. */
  intact: boolean;
}

/** Who is using this browser. Keys and tokens stay behind this interface. */
export interface IdentityClient {
  readonly phase: Phase;
  readonly health: Health | null;
  /** The unlocked account. */
  readonly me: Me | null;
  /** The last account used in this browser, to prefill sign-in. */
  readonly remembered: { username: string; displayName: string } | null;
  readonly prefs: Prefs;
  /** Why the last session ended, shown once on the sign-in screen. */
  readonly notice: string | null;

  /** A named server admin, as the server last said. */
  readonly isAdmin: boolean;

  /** Start up signed out. Keys are unlocked only by signing in. */
  boot(): Promise<void>;
  /** Ask the server how it is and move to the matching phase. */
  refreshHealth(): Promise<Health | null>;
  /** Get ready for a passphrase, so that unlocking is quick. */
  warm(): void;
  /** Returns the recovery key, which is shown exactly once. */
  signUp(input: SignUpInput): Promise<{ recoveryKey: string }>;
  /** The same in two steps, so the recovery key can be saved before the account exists. */
  prepareSignUp(input: SignUpInput): Promise<PreparedSignUp>;
  /** Organization sign-in in a pop-up. Call it from a click. */
  verifyWithProvider(): Promise<ProviderGrant>;
  signInWithProvider(username: string, recoveryKey: string, grant: string): Promise<void>;
  /** Link the organization identity to this account. Call it from a click. */
  linkProvider(passphrase?: string): Promise<void>;
  /** Admins only: end a person's old identity and return the code they enroll with. */
  reprovision(username: string, passphrase?: string): Promise<{ code: string; expires: number }>;
  /** Throws TooManyDevices if this would be one browser too many. */
  signIn(username: string, passphrase: string): Promise<void>;
  recover(username: string, recoveryKey: string, newPassphrase: string): Promise<void>;
  /** Signs out the account's other browsers. */
  changePassphrase(current: string, next: string): Promise<void>;
  /** Returns the new recovery key; the old one stops working. */
  replaceRecoveryKey(passphrase?: string): Promise<string>;
  setPrefs(change: Partial<Prefs>): Promise<void>;
  /** Drop the keys. The passphrase is needed to get back in. */
  lock(notice?: string | null): Promise<void>;
  /** Sign out, remove this browser from the account and erase what it stored. */
  forgetThisBrowser(): Promise<void>;
  devices(): Promise<DeviceInfo[]>;
  removeDevice(id: string): Promise<void>;
  activity(): Promise<Activity>;
}

// ------------------------------------------------------------------- vault

export type ItemType = 'login' | 'note' | 'secret';

export interface Field {
  k: string;
  v: string;
}

export interface ItemData {
  type: ItemType;
  title: string;
  favorite?: boolean;
  tags?: string[];
  /** login */
  username?: string;
  password?: string;
  url?: string;
  /** secret: named values, like a KV secret */
  fields?: Field[];
  /** all types */
  notes?: string;
}

export interface Item {
  id: string;
  version: number;
  created: number;
  updated: number;
  deleted: boolean;
  data: ItemData;
  /** Lowercased text used by search. */
  haystack: string;
}

export interface ItemFilter {
  query?: string;
  type?: ItemType | 'all';
  trash?: boolean;
}

export type ItemCounts = Record<ItemType | 'all' | 'trash', number>;

export interface VaultClient {
  readonly items: ReadonlyMap<string, Item>;
  /** The list can render. */
  readonly loaded: boolean;
  /** The server has confirmed the list. */
  readonly synced: boolean;
  sync(): Promise<void>;
  /** Favourites first, then by title. */
  list(filter?: ItemFilter): Item[];
  counts(): ItemCounts;
  /**
   * Save a new item (`id` null) or a new version of an existing one. Throws
   * VersionConflict unless the server still holds version `basedOn`.
   */
  save(id: string | null, data: ItemData, basedOn?: number): Promise<Item>;
  /** Move to the trash, from where it can be restored. */
  trash(id: string): Promise<void>;
  restore(id: string): Promise<void>;
  /** Erase every version. This cannot be undone. */
  destroy(id: string): Promise<void>;
  history(id: string): Promise<Wire<'VaultHistory'>>;
  version(id: string, v: number): Promise<ItemData>;
}

// ------------------------------------------------------------------- files

export interface Manifest {
  v: 1;
  name: string;
  size: number;
  type: string;
  modified: number;
  chunkSize: number;
  chunks: number;
}

export interface FileEntry {
  id: string;
  name: string;
  size: number;
  type: string;
  modified: number;
  created: number;
  /** Bytes on the server. */
  stored: number;
  chunks: number;
  chunkSize: number;
  scope: 'drive' | 'transfer';
  /** Anyone with the link can download. */
  link: boolean;
  /** 0, or when the server deletes it. */
  expires: number;
  key: Bytes;
}

/** What is needed to fetch a file: where it is and the key that opens it. */
export interface FileRef {
  id: string;
  key: Bytes;
  /** True for the owner, who is authorised by the session alone. */
  own: boolean;
}

export interface UploadOptions {
  /** `transfer` files expire; `drive` files stay until deleted. */
  scope?: 'drive' | 'transfer';
  /** Allow download with the link alone, without an account. */
  link?: boolean;
}

export type UploadSource = Blob & { name?: string; lastModified?: number };

export interface FilesClient {
  /** Newest first. */
  readonly entries: readonly FileEntry[];
  readonly loaded: boolean;
  readonly synced: boolean;
  refresh(): Promise<void>;
  get(id: string): FileEntry | undefined;
  usage(): { count: number; size: number; stored: number };
  upload(file: UploadSource, opts?: UploadOptions): Promise<FileEntry>;
  remove(id: string): Promise<void>;
  /** Switch link sharing on or off. Off stops existing links at once. */
  setLink(id: string, enabled: boolean): Promise<void>;
  /** The link to give someone. The part after `#` holds the key. */
  shareLink(entry: FileEntry, origin?: string): string;
  ref(entry: FileEntry): FileRef;
}

export interface Transfer {
  id: number;
  kind: 'upload' | 'download';
  name: string;
  size: number;
  /** Plaintext bytes finished. */
  done: number;
  /** Bytes sent or received after compression and encryption. */
  wire: number;
  state: 'active' | 'done' | 'failed' | 'cancelled';
  error?: string;
  started: number;
  finished?: number;
  cancel(): void;
}

/** Downloads and progress. Works without an account, for shared links. */
export interface TransfersClient {
  /** Newest first. */
  readonly list: readonly Transfer[];
  clearFinished(): void;
  manifest(ref: FileRef): Promise<Manifest & { stored: number; expires: number }>;
  download(ref: FileRef, manifest: Manifest): Promise<Blob>;
  /** Download to the person's disk. Call it from a click: large files ask where to go first. */
  save(ref: FileRef, manifest: Manifest): Promise<void>;
}

// --------------------------------------------------------------- messaging

export interface Contact {
  uid: string;
  username: string;
  displayName: string;
  /** The account key seen when this contact was added. It never changes. */
  accountPub: string;
  /** The safety number was compared with this person. */
  verified: boolean;
  added: number;
  /** Device ids the last successful send covered. */
  devices: string[];
  unread: number;
  last: { ts: number; text: string; out: boolean } | null;
}

export interface ChatFile {
  id: string;
  key: string;
  name: string;
  size: number;
  type: string;
}

export interface ChatMessage {
  id: string;
  ts: number;
  out: boolean;
  kind: 'text' | 'file' | 'notice';
  body: string;
  file?: ChatFile;
  state?: 'sending' | 'sent' | 'delivered' | 'failed';
  error?: string;
}

/**
 * offline     no connection; sends fall back to plain requests
 * connecting  opening the connection
 * online      live
 * passive     another tab of this browser holds the connection
 */
export type LinkState = 'offline' | 'connecting' | 'online' | 'passive';

export interface MessagingClient {
  readonly contacts: ReadonlyMap<string, Contact>;
  readonly link: LinkState;
  readonly loaded: boolean;
  /** Messages that arrived while away have been received. */
  readonly synced: boolean;
  /** The open conversation, oldest first. */
  readonly thread: readonly ChatMessage[];
  readonly threadPeer: string | null;
  /** There are older messages than the ones loaded. */
  readonly threadMore: boolean;
  /** Is the open conversation actually being looked at? Set by the UI. */
  attentive: () => boolean;

  /** Most recent conversation first. */
  list(): Contact[];
  unreadTotal(): number;
  /** Find someone by exact username. */
  addContact(username: string): Promise<Contact>;
  setVerified(uid: string, verified: boolean): Promise<void>;
  /** Remove a contact and the conversation with them from this browser. */
  removeContact(uid: string): Promise<void>;
  safetyNumber(uid: string): Promise<string>;
  openThread(uid: string): Promise<void>;
  loadEarlier(): Promise<void>;
  closeThread(): void;
  markRead(uid: string): Promise<void>;
  /** Failure to deliver shows on the message, as `state: 'failed'`. */
  sendText(peer: string, body: string): Promise<void>;
  /** Send a file that is already uploaded. */
  sendFile(peer: string, file: ChatFile, caption?: string): Promise<void>;
  /** Try a failed message again; it cannot arrive twice. */
  retry(peer: string, id: string): Promise<void>;
  /** Make this tab the live one. */
  takeOver(): Promise<void>;
}

// ------------------------------------------------------------------ server

/** Server set-up and operation. These need key shares or the operator token, not an account. */
export interface ServerClient {
  init(shares: number, threshold: number): Promise<{ shares: string[]; threshold: number; operatorToken: string }>;
  unseal(share: string): Promise<Wire<'UnsealStatus'>>;
  /** Discard the shares entered so far. */
  resetUnseal(): Promise<void>;
  seal(operatorToken: string): Promise<void>;
  rotate(operatorToken: string): Promise<{ term: number }>;
  status(operatorToken: string): Promise<Wire<'ServerStatus'>>;
}

// ------------------------------------------------------------------ events

export interface ClientEvents {
  /** An account was unlocked; `client.account` is available. */
  unlocked: { me: Me };
  /** Keys are about to be dropped; `client.account` is still available. */
  locked: { me: Me };
  /** Anything on `client.identity` changed. */
  session: { phase: Phase };
  /** The account's list of browsers changed. */
  devices: Record<string, never>;
  vault: { synced: boolean };
  files: { synced: boolean };
  transfers: { active: number };
  /** The contact list, a preview or an unread count changed. */
  contacts: { unread: number };
  /** The open conversation changed. */
  thread: { peer: string | null };
  /** The live connection changed state or caught up. */
  link: { state: LinkState; synced: boolean };
}

export type EventName = keyof ClientEvents;

// ------------------------------------------------------------------ client

/** What an unlocked account can use. It exists exactly as long as the keys do. */
export interface AccountClient {
  readonly me: Me;
  readonly vault: VaultClient;
  readonly files: FilesClient;
  readonly messaging: MessagingClient;
}

export interface Client {
  readonly identity: IdentityClient;
  readonly transfers: TransfersClient;
  readonly server: ServerClient;
  /** Null while locked. */
  readonly account: AccountClient | null;
  /** Returns a function that stops listening. */
  on<N extends EventName>(name: N, fn: (payload: ClientEvents[N]) => void): () => void;
  /** Pull anything that changed while the tab was away or offline. */
  catchUp(): void;
}
