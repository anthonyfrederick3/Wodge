# chat-archival-bot

A **transparent E2EE compliance archival member** for the Chat homeserver — the
Element "Audit Bot" pattern. It is a declared, visible service account that a
room invites like any other member; because it is a real member it legitimately
receives the Megolm keys and writes the **decrypted** content to a tamper-evident,
append-only archive.

This exists because pure E2EE is incompatible with federal-records obligations
(Federal Records Act, NARA GRS 6.1 "Capstone", FOIA, litigation holds): you can't
preserve or produce what no one can read. The bot keeps E2EE **intact** — keys are
still shared only with _declared_ members, no crypto is broken, no silent escrow
key exists — while making recording **honest and disclosed** (the bot is in the
member list, un-hideable, and the client shows a "Recorded for compliance" badge).

Design + rationale: [`../docs/crypto-recovery-and-archival-decision.md`](../docs/crypto-recovery-and-archival-decision.md).

> **Scope of _this_ archive.** This is the on-host, client-of-record archive
> (decrypt → hash-chained NDJSON). The **authoritative** retention copy is the
> server-side WORM store / SIEM (see `../docs/audit-trail-architecture.md`); this
> file is the collection point that feeds it. The AO / records officer sets the
> policy dials (which rooms, whether DMs, retention tier) — the bot just enforces
> the room scope it's given.

## Run it (the easy command)

It's a standalone Node package — nothing in the main app depends on it, and it
depends on nothing in the app. On **any** homeserver:

```bash
cd archival-bot
npm install
npm run build

# point it at a homeserver + a service account, then:
ARCHIVAL_BOT_HOMESERVER=https://chat.agency.gov \
ARCHIVAL_BOT_ACCESS_TOKEN=syt_... \
npm start
```

Or copy `.env.example` → `.env`, fill it in, and `npm start`. Config is entirely
environment-driven (see `.env.example`), so the same build runs anywhere — no code
change to move to another server. Invite the bot's account to the rooms in scope
(or let a server-side auto-invite policy do it); it joins and starts archiving.

For a throwaway local run: `npm run dev` (ts, no build step).

> Requires Node ≥ 22. The E2EE crypto is the official
> `@matrix-org/matrix-sdk-crypto-nodejs` (rust-sdk) via `matrix-bot-sdk` — same
> crypto family as the app, no custom cryptography.

## The archive format

Append-only NDJSON, one record per line, with a SHA-256 **hash chain** — the same
tamper-evident chain-of-custody the app's audit log uses. Each record links to the
previous line's bytes via `prevHash` (`sha256:0` for the genesis record), so
editing or deleting any earlier line breaks the chain.

```json
{
  "ts": "…",
  "version": 1,
  "roomId": "!…",
  "eventId": "$…",
  "sender": "@…",
  "type": "m.room.message",
  "content": { "body": "…" },
  "encrypted": true,
  "prevHash": "sha256:…"
}
```

Verify a chain at any time:

```bash
npm run verify-archive -- data/archive.ndjson
# OK — 128 record(s), hash chain intact.   (exit 0)
# TAMPERED — chain breaks at record #42 …  (exit 1)
```

Undecryptable events are recorded as explicit `m.room.encrypted` markers rather
than dropped, so gaps are visible in the record.

## Verify it works (against a real homeserver)

`verification/live-verify.ts` registers two fresh accounts, has one create an
**encrypted** room and invite the bot, sends an encrypted message, and asserts the
bot **decrypted** it into the archive with `encrypted: true` and an intact chain.
Self-skips when no homeserver is reachable.

```bash
E2E_SYNAPSE_URL=http://127.0.0.1:8008 npx tsx verification/live-verify.ts
# PASS — bot decrypted the E2EE message and archived plaintext: …
```

## Tests

```bash
npm test        # pure unit tests (config parsing, hash chain, event mapping) — offline
npm run typecheck
```

## Operational notes

- **Key material at rest.** `ARCHIVAL_BOT_STORAGE` holds the crypto store (the
  Megolm keys that decrypt CUI) and the archive. This is a **server-side** service
  in the homeserver's trust domain — the app's browser "nothing at rest" IL-4
  posture is about clients; the archive is the sanctioned retention surface. Put
  it on durable, access-controlled storage.
- **Restart-safe.** Sync position and the crypto store persist, and the archive
  writer continues the existing hash chain on restart.
- **Least privilege.** The bot uses only its own account + membership; it needs no
  server-admin rights. Scope with `ARCHIVAL_BOT_ROOMS` when policy limits which
  rooms are captured.
