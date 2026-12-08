// What travels between this client and the server, field by field.
//
// The TypeScript types below are derived from WIRE, and WIRE must equal
// `contract/wire.json` (tests/wire.test.ts). The server's Rust types are
// checked against the same file (server/src/dto.rs), so the two cannot drift.
//
// To change the protocol: edit WIRE, run `npm run wire` to rewrite the file,
// then change the Rust type until `cargo test` passes.
//
// Type expressions:
//   string number boolean json    as in JSON; `json` is anything
//   Name                          another entry of WIRE
//   'a'|'b'                       one of these strings
//   T[]    {}T    T|null          list, map with string keys, nullable
// A key ending in `?` may be left out.

export const WIRE = {
  Done: { ok: 'boolean' },
  ErrorBody: { error: 'string', message: 'string', 'detail?': 'json' },

  // identity
  Kdf: { alg: "'argon2id'", m: 'number', t: 'number', p: 'number', salt: 'string' },
  SignedPrekey: { id: 'number', key: 'string', sig: 'string' },
  OneTimeKey: { id: 'number', key: 'string' },
  DeviceReq: { id: 'string', label: 'string', ik_sign: 'string', ik_dh: 'string', cert: 'string', spk: 'SignedPrekey', 'opks?': 'OneTimeKey[]' },
  RegisterReq: {
    username: 'string',
    display_name: 'string',
    'kdf?': 'Kdf',
    'auth_pub?': 'string',
    'wrapped_ak?': 'string',
    'oidc_grant?': 'string',
    'enrollment_code?': 'string',
    recovery_auth_pub: 'string',
    recovery_wrapped_ak: 'string',
    account_pub: 'string',
    box_pub: 'string',
    box_sig: 'string',
    device: 'DeviceReq',
  },
  StartReq: { username: 'string', 'method?': "'passphrase'|'recovery'|'oidc'", 'oidc_grant?': 'string' },
  FinishReq: { username: 'string', 'method?': "'passphrase'|'recovery'|'oidc'", challenge: 'string', signature: 'string', 'device_id?': 'string', 'oidc_grant?': 'string' },
  PassphraseReq: { kdf: 'Kdf', auth_pub: 'string', wrapped_ak: 'string' },
  RecoveryReq: { recovery_auth_pub: 'string', recovery_wrapped_ak: 'string' },
  AddDeviceReq: { device: 'DeviceReq' },
  PrekeyReq: { 'spk?': 'SignedPrekey', 'opks?': 'OneTimeKey[]' },
  LookupReq: { username: 'string' },
  BundleReq: { 'devices?': 'string[]' },
  PublicUser: { id: 'string', username: 'string', display_name: 'string', account_pub: 'string', box_pub: 'string', box_sig: 'string' },
  UserWithDevices: { id: 'string', username: 'string', display_name: 'string', account_pub: 'string', box_pub: 'string', box_sig: 'string', devices: 'string[]' },
  Registered: { token: 'string', expires: 'number', user: 'PublicUser', device_id: 'string|null' },
  AuthStarted: { kdf: 'Kdf', challenge: 'string' },
  AuthFinished: { token: 'string', expires: 'number', user: 'PublicUser', wrapped_ak: 'string', device_id: 'string|null' },
  PassphraseChanged: { ok: 'boolean', signed_out: 'number' },
  OwnUser: { id: 'string', username: 'string', display_name: 'string', account_pub: 'string', kdf: 'Kdf', created: 'number' },
  OwnDevice: { id: 'string', label: 'string', created: 'number', last_seen: 'number', ik_sign: 'string', current: 'boolean' },
  Me: { is_admin: 'boolean', user: 'OwnUser', device_id: 'string|null', devices: 'OwnDevice[]', prekeys: 'number', expires: 'number' },
  OidcPollReq: { grant: 'string' },
  OidcStarted: { url: 'string', grant: 'string' },
  OidcStatus: { ready: 'boolean', username: 'string|null' },
  ReprovisionReq: { username: 'string' },
  Reprovisioned: { enrollment_code: 'string', expires: 'number' },
  DeviceAdded: { token: 'string', expires: 'number', device_id: 'string|null' },
  PrekeyCount: { prekeys: 'number' },
  Bundle: { device_id: 'string', ik_sign: 'string', ik_dh: 'string', cert: 'string', spk: 'SignedPrekey', opk: 'OneTimeKey|null' },
  Bundles: { user: 'PublicUser', bundles: 'Bundle[]' },
  AuditEntry: { n: 'number', prev: 'string', hash: 'string', body: 'string' },
  AuditLog: { genesis: 'string', head: 'string', count: 'number', entries: 'AuditEntry[]' },

  // vault
  VaultPutReq: { cas: 'number', data: 'string' },
  VaultItem: { id: 'string', version: 'number', created: 'number', updated: 'number', deleted: 'boolean', destroyed: 'boolean', data: 'string|null' },
  VaultChanges: { rev: 'number', items: 'VaultItem[]' },
  VaultSaved: { version: 'number', rev: 'number', created: 'number', updated: 'number' },
  VaultRev: { rev: 'number' },
  Version: { v: 'number', created: 'number' },
  VaultHistory: { current: 'number', versions: 'Version[]' },
  VaultVersion: { version: 'number', data: 'string' },

  // files
  FileCreateReq: { meta: 'string', 'wrapped_key?': 'string', cap_hash: 'string', 'scope?': "'drive'|'transfer'|'room'", 'link?': 'boolean' },
  FileCompleteReq: { chunks: 'number', 'meta?': 'string' },
  FileLinkReq: { enabled: 'boolean' },
  File: {
    id: 'string',
    state: "'uploading'|'ready'",
    scope: "'drive'|'transfer'|'room'",
    chunks: 'number',
    stored: 'number',
    created: 'number',
    expires: 'number',
    link: 'boolean',
    meta: 'string',
    wrapped_key: 'string',
  },
  FileList: { files: 'File[]' },
  FileCreated: { id: 'string' },
  ChunkStored: { n: 'number', size: 'number' },
  UploadStatus: { state: "'uploading'|'ready'", present: 'number[]' },

  // messaging
  Envelope: { id: 'string', room: 'string', from_user: 'string', from_device: 'string', ct: 'string', ts: 'number' },
  Delivery: { env: 'Envelope', item: 'Item|null' },
  Sent: { id: 'string', ts: 'number' },
  DeviceMismatch: { missing: '{}string[]', deleted: '{}string[]' },

  // rooms
  Room: {
    id: 'string',
    kind: "'room'|'space'|'dm'",
    visibility: "'private'|'space'|'public'",
    invite: "'members'|'moderators'",
    label: 'string|null',
    parent: 'string|null',
    rev: 'number',
    epoch: 'number',
    stale: 'boolean',
    meta: 'string',
    meta_epoch: 'number',
    boards: 'boolean',
    edit_level: 'number',
    recorded: 'boolean',
    created: 'number',
    creator: 'string',
  },
  Member: { uid: 'string', level: 'number', state: "'joined'|'invited'|'banned'", since: 'number', by: 'string' },
  Item: {
    id: 'string',
    ts: 'number',
    kind: 'string',
    from: 'string',
    from_device: 'string|null',
    body: 'string|null',
    mid: 'string|null',
    'aux?': 'boolean',
    target: 'string|null',
    level: 'number|null',
    removed_by: 'string|null',
  },
  RoomCreateReq: {
    id: 'string',
    kind: "'room'|'space'|'dm'",
    visibility: "'private'|'space'|'public'",
    invite: "'members'|'moderators'",
    'label?': 'string',
    'parent?': 'string',
    meta: 'string',
    boards: 'boolean',
    grants: '{}string',
  },
  RoomUpdateReq: {
    'meta?': 'string',
    'visibility?': "'private'|'space'|'public'",
    'label?': 'string',
    'invite?': "'members'|'moderators'",
    'parent?': 'string',
    'boards?': 'boolean',
    'edit_level?': 'number',
  },
  RoomInviteReq: { uid: 'string', grant: 'string' },
  RoomMemberReq: { uid: 'string', action: "'kick'|'ban'|'unban'|'level'|'transfer'", 'level?': 'number' },
  RoomKeysReq: { epoch: 'number', grants: '{}string', 'prev?': 'string', 'meta?': 'string' },
  RoomSendReq: { rev: 'number', mid: 'string', body: 'string', aux: 'boolean', recipients: '{}{}string', key: 'string' },
  SaveKeysReq: { keys: '{}string' },
  RedactReq: { id: 'string' },
  ReadReq: { id: 'string', private: 'boolean' },
  PrivateReq: { 'data?': 'string' },
  RoomCreated: { id: 'string' },
  RoomKey: { epoch: 'number', from: 'string', sealed: 'string' },
  RoomView: {
    room: 'Room',
    members: 'Member[]',
    key: 'RoomKey|null',
    chain: 'string[]',
    keyless: 'string[]',
    read: '{}string',
    marker: 'string|null',
    unread: 'number',
    last: 'string|null',
  },
  UserCard: {
    id: 'string',
    username: 'string',
    display_name: 'string',
    account_pub: 'string',
    box_pub: 'string',
    box_sig: 'string',
    service: 'boolean',
    disabled: 'boolean',
  },
  RoomList: { rooms: 'RoomView[]', users: '{}UserCard', devices: '{}string[]' },
  DirectoryRoom: { id: 'string', kind: "'room'|'space'", label: 'string', parent: 'string|null', members: 'number', recorded: 'boolean' },
  Directory: { rooms: 'DirectoryRoom[]' },
  History: { items: 'Item[]', keys: '{}string', more: 'boolean' },
  PrivateRecords: { records: '{}string' },

  // live documents
  Doc: {
    id: 'string',
    room: 'string',
    kind: "'board'|'design'|'retro'|'doc'",
    meta: 'string',
    meta_epoch: 'number',
    creator: 'string',
    created: 'number',
    updated: 'number',
    seq: 'number',
    base: 'number',
    live: 'boolean',
    frozen: 'boolean',
    deleted: 'number|null',
  },
  DocUpdate: { seq: 'number', epoch: 'number', from: 'string', ts: 'number', ct: 'string' },
  DocSnapshot: { seq: 'number', epoch: 'number', ct: 'string' },
  DocCreateReq: { id: 'string', kind: "'board'|'design'|'retro'|'doc'", epoch: 'number', meta: 'string', 'ct?': 'string' },
  DocAppendReq: { epoch: 'number', ct: 'string' },
  DocUpdateReq: { action: "'rename'|'close'|'delete'|'restore'", 'epoch?': 'number', 'meta?': 'string' },
  DocList: { docs: 'Doc[]' },
  DocState: { doc: 'Doc', snapshot: 'DocSnapshot|null', updates: 'DocUpdate[]' },
  Appended: { seq: 'number' },

  // administration
  Policy: { registration: "'open'|'invite'", record: "'none'|'chosen'|'all'", archive: 'string|null' },
  AdminUser: {
    id: 'string',
    username: 'string',
    display_name: 'string',
    admin: 'boolean',
    service: 'boolean',
    disabled: 'boolean',
    pending: 'boolean',
    created: 'number',
    last_seen: 'number',
    devices: 'number',
  },
  AdminRoom: {
    id: 'string',
    kind: "'room'|'space'",
    visibility: "'private'|'space'|'public'",
    label: 'string|null',
    members: 'number',
    recorded: 'boolean',
    created: 'number',
  },
  PendingInvite: { username: 'string', display_name: 'string', service: 'boolean', admin: 'boolean', expires: 'number' },
  AdminOverview: { users: 'AdminUser[]', rooms: 'AdminRoom[]', invites: 'PendingInvite[]', policy: 'Policy' },
  CreateUserReq: { username: 'string', display_name: 'string', service: 'boolean', admin: 'boolean' },
  ActionReq: { action: 'string' },
  BootstrapReq: { username: 'string' },
  Bootstrapped: { enrollment_code: 'string|null' },

  // WebSocket frames
  'ClientMsg.auth': { t: "'auth'", token: 'string' },
  'ClientMsg.ack': { t: "'ack'", ids: 'string[]' },
  'ClientMsg.signal': { t: "'signal'", room: 'string', 'doc?': 'string', ct: 'string' },
  'ClientMsg.watch': { t: "'watch'", room: 'string', doc: 'string', on: 'boolean' },
  'ClientMsg.ping': { t: "'ping'", 'n?': 'number' },
  'ServerMsg.ready': { t: "'ready'", device: 'string', time: 'number', prekeys: 'number' },
  'ServerMsg.batch': { t: "'batch'", items: 'Delivery[]' },
  'ServerMsg.synced': { t: "'synced'" },
  'ServerMsg.msg': { t: "'msg'", env: 'Envelope', item: 'Item|null' },
  'ServerMsg.room': { t: "'room'", room: 'string' },
  'ServerMsg.item': { t: "'item'", room: 'string', item: 'Item' },
  'ServerMsg.read': { t: "'read'", room: 'string', uid: 'string', id: 'string' },
  'ServerMsg.signal': { t: "'signal'", room: 'string', doc: 'string|null', from: 'string', device: 'string', ct: 'string' },
  'ServerMsg.private': { t: "'private'", name: 'string', data: 'string|null' },
  'ServerMsg.doc': { t: "'doc'", doc: 'Doc' },
  'ServerMsg.update': { t: "'update'", doc: 'string', update: 'DocUpdate' },
  'ServerMsg.pong': { t: "'pong'", n: 'number', time: 'number' },
  'ServerMsg.replaced': { t: "'replaced'" },
  'ServerMsg.vault': { t: "'vault'", rev: 'number' },
  'ServerMsg.files': { t: "'files'" },
  'ServerMsg.devices': { t: "'devices'" },
  'ServerMsg.error': { t: "'error'", error: 'string', message: 'string', 'detail?': 'json' },
  'ServerMsg.invalid': { t: "'invalid'", message: 'string' },

  // server operation
  SealInfo: { type: 'string', shares: 'number', threshold: 'number', progress: 'number' },
  Health: { initialized: 'boolean', sealed: 'boolean', version: 'string', time: 'number', dev: 'boolean', seal: 'SealInfo|null', term: 'number|null' },
  InitReq: { 'shares?': 'number', 'threshold?': 'number' },
  Initialized: { shares: 'string[]', threshold: 'number', operator_token: 'string' },
  UnsealReq: { 'share?': 'string', 'reset?': 'boolean' },
  UnsealStatus: { sealed: 'boolean', progress: 'number', threshold: 'number' },
  Sealed: { sealed: 'boolean' },
  Rotated: { term: 'number' },
  Term: { term: 'number', created: 'number' },
  Counts: { users: 'number', devices: 'number', vault_items: 'number', files: 'number', queued_messages: 'number', tokens: 'number' },
  ServerStatus: {
    term: 'number',
    terms: 'Term[]',
    encryptions_since_unseal: 'number',
    uptime_s: 'number',
    connections: 'number',
    db_bytes: 'number',
    counts: 'Counts',
  },
} as const;

type Schema = typeof WIRE;
export type WireName = keyof Schema;

type Parse<S> = S extends 'string'
  ? string
  : S extends 'number'
    ? number
    : S extends 'boolean'
      ? boolean
      : S extends 'json'
        ? unknown
        : S extends `${infer T}|null`
          ? Parse<T> | null
          : S extends `{}${infer T}`
            ? Record<string, Parse<T>>
            : S extends `${infer T}[]`
              ? Parse<T>[]
              : S extends `'${infer A}'|${infer Rest}`
                ? A | Parse<Rest>
                : S extends `'${infer A}'`
                  ? A
                  : S extends WireName
                    ? Wire<S>
                    : never;

type Fields<T> = { -readonly [K in keyof T as K extends `${string}?` ? never : K]: Parse<T[K]> } & {
  -readonly [K in keyof T as K extends `${infer N}?` ? N : never]?: Parse<T[K]>;
};

/** The type of a request, response or frame, by its name in WIRE. */
export type Wire<N extends WireName> = N extends WireName ? Fields<Schema[N]> : never;
export type ServerMsg = Wire<Extract<WireName, `ServerMsg.${string}`>>;
export type ClientMsg = Wire<Extract<WireName, `ClientMsg.${string}`>>;
