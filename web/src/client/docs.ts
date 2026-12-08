import type * as Y from 'yjs';

export type DocKind = 'board' | 'design' | 'retro' | 'doc';

export interface DocInfo {
  id: string;
  room: string;
  kind: DocKind;
  name: string;
  creator: string;
  created: number;
  updated: number;
  live: boolean;
  frozen: boolean;
  deleted: number | null;
}

export interface Peer {
  uid: string;
  device: string;
  data: Record<string, unknown>;
  seen: number;
}

export type DocLink = 'loading' | 'live' | 'offline' | 'closed';

export interface OpenDoc {
  readonly id: string;
  readonly room: string;
  readonly kind: DocKind;
  readonly ydoc: Y.Doc;
  readonly link: DocLink;
  readonly editable: boolean;
  readonly saved: boolean;
  readonly peers: ReadonlyMap<string, Peer>;
  signal(data: Record<string, unknown>): void;
  watch(fn: () => void): () => void;
  flush(): Promise<void>;
  close(): void;
}

export interface DocsClient {
  list(room: string): DocInfo[];
  get(id: string): DocInfo | undefined;
  load(room: string): Promise<void>;
  create(room: string, kind: DocKind, name: string, start?: (doc: Y.Doc) => void): Promise<DocInfo>;
  rename(room: string, id: string, name: string): Promise<void>;
  finish(room: string, id: string): Promise<void>;
  remove(room: string, id: string): Promise<void>;
  restore(room: string, id: string): Promise<void>;
  open(room: string, id: string): Promise<OpenDoc>;
}
