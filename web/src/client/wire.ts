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
  PublicUser: { id: 'string', username: 'string', display_name: 'string', account_pub: 'string' },
  UserWithDevices: { id: 'string', username: 'string', display_name: 'string', account_pub: 'string', devices: 'string[]' },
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
  FileCreateReq: { meta: 'string', 'wrapped_key?': 'string', cap_hash: 'string', 'scope?': "'drive'|'transfer'", 'link?': 'boolean' },
  FileCompleteReq: { chunks: 'number', 'meta?': 'string' },
  FileLinkReq: { enabled: 'boolean' },
  File: {
    id: 'string',
    state: "'uploading'|'ready'",
    scope: "'drive'|'transfer'",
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
  Envelope: { id: 'string', from_user: 'string', from_device: 'string', ct: 'string', ts: 'number' },
  /** recipients: user id -> device id -> ciphertext */
  SendReq: { peer: 'string', recipients: '{}{}string' },
  Sent: { id: 'string', ts: 'number' },
  DeviceMismatch: { missing: '{}string[]', deleted: '{}string[]' },

  // WebSocket frames
  'ClientMsg.auth': { t: "'auth'", token: 'string' },
  'ClientMsg.ack': { t: "'ack'", ids: 'string[]' },
  'ClientMsg.send': { t: "'send'", rid: 'number', peer: 'string', recipients: '{}{}string' },
  'ClientMsg.ping': { t: "'ping'", 'n?': 'number' },
  'ServerMsg.ready': { t: "'ready'", device: 'string', time: 'number', prekeys: 'number' },
  'ServerMsg.batch': { t: "'batch'", items: 'Envelope[]' },
  'ServerMsg.synced': { t: "'synced'" },
  'ServerMsg.msg': { t: "'msg'", env: 'Envelope' },
  'ServerMsg.sent': { t: "'sent'", rid: 'number', id: 'string', ts: 'number' },
  'ServerMsg.failed': { t: "'failed'", rid: 'number', error: 'string', message: 'string', 'detail?': 'json' },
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
