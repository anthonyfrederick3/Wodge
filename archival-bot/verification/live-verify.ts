/**
 * LIVE end-to-end verification (not part of `npm test` — needs a homeserver).
 *
 *   E2E_SYNAPSE_URL=http://127.0.0.1:8008 npx tsx verification/live-verify.ts
 *
 * Proves the whole point of the archival bot against a real Synapse:
 *   1. registers two fresh accounts (an "Alice" sender + the archival bot);
 *   2. starts the bot (crypto store + auto-join);
 *   3. Alice creates an END-TO-END ENCRYPTED room and invites the bot;
 *   4. the bot auto-joins (declared, visible member → legitimately gets keys);
 *   5. Alice sends an encrypted message;
 *   6. the bot DECRYPTS it and appends the plaintext to the hash-chained archive.
 * Asserts the decrypted body landed in the archive with encrypted=true, then the
 * chain verifies. Self-skips (exit 0) when no Synapse is reachable.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sdk from "matrix-bot-sdk";
import matrixCrypto from "@matrix-org/matrix-sdk-crypto-nodejs";
import { ArchiveWriter, verifyChain } from "../src/archive.js";
import { startBot } from "../src/bot.js";
import type { ArchivalBotConfig } from "../src/config.js";

const {
  MatrixAuth,
  MatrixClient,
  SimpleFsStorageProvider,
  RustSdkCryptoStorageProvider,
  LogService,
  LogLevel,
} = sdk;
const { StoreType } = matrixCrypto;

const SYNAPSE = process.env.E2E_SYNAPSE_URL ?? "http://127.0.0.1:8008";
const PASSWORD = "archival-bot-live-1";

LogService.setLevel(LogLevel.ERROR);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function reachable(): Promise<boolean> {
  try {
    const r = await fetch(`${SYNAPSE}/_matrix/client/versions`, {
      signal: AbortSignal.timeout(2000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function post(path_: string, body: object): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${SYNAPSE}${path_}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (r.status !== 429 || attempt >= 6) return r;
    const retry = ((await r.json().catch(() => ({}))) as { retry_after_ms?: number })
      .retry_after_ms;
    await sleep(Math.min(retry ?? 500 * 2 ** attempt, 8000));
  }
}

async function register(username: string): Promise<void> {
  const first = await post("/_matrix/client/v3/register", { username, password: PASSWORD });
  if (first.ok) return;
  const body = (await first.json()) as { session?: string };
  if (first.status !== 401 || typeof body.session !== "string") {
    throw new Error(`register ${username}: HTTP ${String(first.status)}`);
  }
  const second = await post("/_matrix/client/v3/register", {
    username,
    password: PASSWORD,
    auth: { type: "m.login.dummy", session: body.session },
  });
  if (!second.ok) throw new Error(`register(dummy) ${username}: HTTP ${String(second.status)}`);
}

async function waitFor<T>(label: string, ms: number, fn: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(1000);
  }
}

async function main(): Promise<void> {
  if (!(await reachable())) {
    console.log(`SKIP — no Synapse at ${SYNAPSE}.`);
    return;
  }

  const stamp = Date.now().toString(36);
  const aliceName = `arch-alice-${stamp}`;
  const botName = `arch-bot-${stamp}`;
  await register(aliceName);
  await register(botName);

  const workDir = await mkdtemp(path.join(tmpdir(), "archival-bot-live-"));
  const archivePath = path.join(workDir, "archive.ndjson");
  let alice: InstanceType<typeof MatrixClient> | undefined;
  let bot: Awaited<ReturnType<typeof startBot>> | undefined;

  try {
    // --- the archival bot (password auth → token, crypto, auto-join) ---
    const config: ArchivalBotConfig = {
      homeserverUrl: SYNAPSE,
      auth: { kind: "password", username: botName, password: PASSWORD },
      storageDir: path.join(workDir, "bot"),
      archivePath,
      autoJoin: true,
      roomAllowlist: null,
    };
    const archive = await ArchiveWriter.open(archivePath);
    bot = await startBot(config, archive, { info: () => {}, error: (m, e) => console.error(m, e) });
    console.log(`bot online as ${bot.userId}`);

    // --- Alice: a second crypto client that creates the encrypted room ---
    const auth = await new MatrixAuth(SYNAPSE).passwordLogin(aliceName, PASSWORD);
    const aliceStore = new SimpleFsStorageProvider(path.join(workDir, "alice-state.json"));
    const aliceCrypto = new RustSdkCryptoStorageProvider(
      path.join(workDir, "alice-crypto"),
      StoreType.Sqlite,
    );
    alice = new MatrixClient(SYNAPSE, auth.accessToken, aliceStore, aliceCrypto);
    await alice.start();

    const roomId = await alice.createRoom({
      name: `archival-live-${stamp}`,
      invite: [bot.userId],
      initial_state: [
        {
          type: "m.room.encryption",
          state_key: "",
          content: { algorithm: "m.megolm.v1.aes-sha2" },
        },
      ],
    });
    console.log(`alice created encrypted room ${roomId}, invited the bot`);

    // The bot must be a JOINED member before Alice sends, so her Megolm session is
    // shared to the bot's device.
    await waitFor("bot to join", 60000, async () => {
      const joined = await bot!.client.getJoinedRooms();
      return joined.includes(roomId) ? true : undefined;
    });
    console.log("bot joined; sending encrypted message…");
    await sleep(2000); // let device-key exchange settle

    const body = `classified-${stamp}`;
    await alice.sendMessage(roomId, { msgtype: "m.text", body });

    // The bot must decrypt + archive it.
    const line = await waitFor("archived decrypted message", 60000, async () => {
      const contents = await readFile(archivePath, "utf8").catch(() => "");
      return contents.split("\n").find((l) => l.includes(body)) ?? undefined;
    });

    const record = JSON.parse(line) as {
      content: { body?: string };
      encrypted: boolean;
      roomId: string;
    };
    const chain = verifyChain((await readFile(archivePath, "utf8")).split("\n"));

    const ok =
      record.content.body === body &&
      record.encrypted === true &&
      record.roomId === roomId &&
      chain.ok;
    if (ok) {
      console.log("PASS — bot decrypted the E2EE message and archived plaintext:");
      console.log(`  body: ${record.content.body}`);
      console.log(`  encrypted flag: ${String(record.encrypted)}`);
      console.log(`  hash chain: ${chain.ok ? "intact" : "BROKEN"}`);
    } else {
      console.error("FAIL", { record, chain });
    }
    exitCode = ok ? 0 : 1;
  } finally {
    // Best-effort cleanup only. We deliberately do NOT gracefully stop() the
    // clients: dropping the rust crypto runtime panic-aborts the process on
    // teardown (a known @matrix-org/matrix-sdk-crypto-nodejs artifact, irrelevant
    // to the result). A hard exit on the determined code sidesteps it.
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

let exitCode = 1;
main()
  .catch((e: unknown) => {
    console.error("fatal:", e);
    exitCode = 1;
  })
  .finally(() => {
    process.exit(exitCode);
  });
