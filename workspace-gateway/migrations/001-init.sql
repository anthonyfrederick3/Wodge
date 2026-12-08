-- Workspace tier: user-owned documents in gateway custody, with a gateway-held ACL.
--
-- The ACL lives here, not in Matrix, because the sharing model has to express
-- audiences Matrix cannot: a link, a whole server, an IdP group, and an owner who
-- is not a member of the room they are sharing into. Rooms remain one principal
-- kind among five (spec §2).

create table if not exists documents (
  doc_id          text primary key,
  owner_mxid      text not null,
  kind            text not null check (kind in ('doc', 'sheet', 'slide', 'form')),
  title           text not null,
  lifecycle       text not null default 'active' check (lifecycle in ('active', 'archived', 'deleted')),
  -- The CryptPad collaborative session key, encrypted at rest like the document.
  session_key_ct  bytea,
  session_key_iv  bytea,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists documents_owner on documents (owner_mxid);

create table if not exists document_blobs (
  doc_id      text primary key references documents (doc_id) on delete cascade,
  ciphertext  bytea not null,
  iv          bytea not null,
  updated_at  timestamptz not null default now()
);

create table if not exists acl (
  doc_id      text not null references documents (doc_id) on delete cascade,
  kind        text not null check (kind in ('user', 'room', 'space', 'domain', 'idp-group', 'link')),
  -- mxid | roomId | server name | stable group id | share-token HASH.
  -- Never a group NAME or PATH: those are mutable, and invariant 7.11 requires
  -- every identifier used in authorization to be immutable.
  value       text not null,
  -- Link rows only. Belongs to THIS row and is evaluated atomically with it, so
  -- an unrelated `domain` row can never satisfy a restricted link.
  domain      text,
  capability  text not null check (capability in ('view', 'edit')),
  granted_by  text not null,
  granted_at  timestamptz not null default now(),
  primary key (doc_id, kind, value)
);
create index if not exists acl_doc on acl (doc_id);

-- Append-only record of ACL changes. Spec §9.6: the records posture needs
-- "who could reach this document on date X" to be answerable, which current rows
-- alone cannot answer.
create table if not exists acl_audit (
  id          bigserial primary key,
  doc_id      text not null,
  action      text not null check (action in ('grant', 'revoke')),
  kind        text not null,
  value       text not null,
  capability  text,
  actor       text not null,
  at          timestamptz not null default now()
);
create index if not exists acl_audit_doc on acl_audit (doc_id, at);
