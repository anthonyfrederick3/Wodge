export type Role = 'member' | 'moderator' | 'owner';
export type RoomKind = 'room' | 'space' | 'dm';
export type Visibility = 'private' | 'space' | 'public';
export type InvitePolicy = 'members' | 'moderators';

export type Trust = 'known' | 'verified' | 'changed';

export interface Person {
  uid: string;
  username: string;
  displayName: string;
  accountPub: string;
  service: boolean;
  disabled: boolean;
  trust: Trust;
}

export interface RoomMember {
  uid: string;
  role: Role;
  state: 'joined' | 'invited' | 'banned';
  since: number;
  by: string;
}

export interface Room {
  id: string;
  kind: RoomKind;
  name: string;
  topic: string;
  image: string | null;
  label: string | null;
  visibility: Visibility;
  invite: InvitePolicy;
  parent: string | null;
  boards: boolean;
  editRole: Role;
  recorded: boolean;
  creator: string;
  created: number;
  me: RoomMember;
  members: RoomMember[];
  readable: boolean;
  unread: number;
  marker: string | null;
  readBy: Record<string, string>;
  activity: number;
}

export interface ChatFile {
  id: string;
  key: string;
  name: string;
  size: number;
  type: string;
}

export interface RoomEvent {
  kind: string;
  target: string | null;
  role: Role | null;
}

export interface Message {
  id: string;
  mid: string;
  ts: number;
  from: string;
  kind: 'text' | 'file' | 'event' | 'removed' | 'unreadable';
  body: string;
  file?: ChatFile;
  thread?: string;
  replies: number;
  lastReply?: number;
  edited?: number;
  reactions: Record<string, string[]>;
  event?: RoomEvent;
  removedBy?: string;
  warning?: string;
  state?: 'sending' | 'failed';
  error?: string;
}

export interface Timeline {
  messages: readonly Message[];
  more: boolean;
  loaded: boolean;
}

export interface NewRoom {
  kind: 'room' | 'space';
  name: string;
  topic?: string;
  visibility: Visibility;
  invite?: InvitePolicy;
  parent?: string;
  boards?: boolean;
  people?: string[];
}

export interface RoomChange {
  name?: string;
  topic?: string;
  image?: string | null;
  visibility?: Visibility;
  label?: string;
  invite?: InvitePolicy;
  parent?: string | null;
  boards?: boolean;
  editRole?: Role;
}

export interface FoundRoom {
  id: string;
  kind: 'room' | 'space';
  label: string;
  parent: string | null;
  members: number;
  recorded: boolean;
}

export type MemberAction = 'kick' | 'ban' | 'unban' | 'transfer' | Role;

export interface Draft {
  body: string;
  file?: ChatFile;
  thread?: string;
}

export interface SearchQuery {
  text: string;
  room?: string;
  from?: string;
  files?: boolean;
  after?: number;
  before?: number;
}

export interface SearchHit {
  room: string;
  message: Message;
  score: number;
}

export type LinkState = 'offline' | 'connecting' | 'online' | 'passive';

export interface RoomsClient {
  readonly link: LinkState;
  readonly synced: boolean;
  readonly loaded: boolean;
  readonly people: ReadonlyMap<string, Person>;
  list(): Room[];
  get(id: string): Room | undefined;
  refresh(): Promise<void>;
  find(username: string): Promise<Person>;
  create(room: NewRoom): Promise<string>;
  direct(uid: string): Promise<string>;
  update(id: string, change: RoomChange): Promise<void>;
  invite(id: string, uid: string): Promise<void>;
  join(id: string): Promise<void>;
  leave(id: string): Promise<void>;
  destroy(id: string): Promise<void>;
  setMember(id: string, uid: string, action: MemberAction): Promise<void>;
  directory(): Promise<FoundRoom[]>;

  timeline(id: string): Timeline;
  open(id: string): Promise<void>;
  loadEarlier(id: string): Promise<void>;
  reveal(id: string, mid: string): Promise<boolean>;
  send(id: string, draft: Draft): Promise<void>;
  edit(id: string, mid: string, body: string): Promise<void>;
  react(id: string, mid: string, emoji: string): Promise<void>;
  remove(id: string, mid: string): Promise<void>;
  retry(id: string, mid: string): Promise<void>;
  cancel(id: string, mid: string): Promise<void>;
  markRead(id: string): Promise<void>;
  typing(id: string): string[];
  setTyping(id: string, on: boolean): void;
  search(query: SearchQuery): Promise<SearchHit[]>;

  safetyNumber(uid: string): Promise<string>;
  setVerified(uid: string, verified: boolean): Promise<void>;
  acceptIdentity(uid: string): Promise<void>;
  takeOver(): Promise<void>;
}

export interface PrivateClient {
  readonly loaded: boolean;
  get<T>(name: string): T | undefined;
  names(prefix: string): string[];
  set(name: string, value: unknown): Promise<void>;
}
