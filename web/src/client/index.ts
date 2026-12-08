// What the UI imports: the contract's types and errors, the client in use, and
// a few pure helpers. tests/boundary.test.ts keeps the UI from reaching past it.

import { b64, unb64 } from '../lib/bytes';
import type { ChatFile, Client, FileEntry, FileRef, Manifest } from './contract';

export type * from './contract';
export { ApiError, CryptoError, TooManyDevices, VersionConflict, explain } from './errors';
export { decodeShare } from '../lib/crypto/filecrypt';
export { generatePassword } from '../lib/password';
export { passphraseStrength, usernameProblem } from '../lib/rules';

/** The client in use. Set once at start-up, before anything is drawn. */
export let client: Client;

export function setClient(c: Client): void {
  client = c;
}

/** How a file travels inside a message. */
export const toChatFile = (f: FileEntry): ChatFile => ({ id: f.id, key: b64(f.key), name: f.name, size: f.size, type: f.type });

/** Where to fetch a file that arrived in a message. */
export const fromChatFile = (f: ChatFile): FileRef => ({ id: f.id, key: unb64(f.key), own: false });

export const manifestOf = (f: FileEntry): Manifest => ({
  v: 1,
  name: f.name,
  size: f.size,
  type: f.type,
  modified: f.modified,
  chunkSize: f.chunkSize,
  chunks: f.chunks,
});
