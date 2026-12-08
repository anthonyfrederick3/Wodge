import { b64, unb64 } from '../lib/bytes';
import type { ChatFile, Client, FileEntry, FileRef, Manifest } from './contract';

export type * from './contract';
export { ApiError, CryptoError, TooManyDevices, VersionConflict, explain } from './errors';
export { decodeShare } from '../lib/crypto/filecrypt';
export { generatePassword } from '../lib/password';
export { passphraseProblem, passphraseStrength, usernameProblem } from '../lib/rules';

export let client: Client;

export function setClient(c: Client): void {
  client = c;
}

export const toChatFile = (f: FileEntry): ChatFile => ({ id: f.id, key: b64(f.key), name: f.name, size: f.size, type: f.type });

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
