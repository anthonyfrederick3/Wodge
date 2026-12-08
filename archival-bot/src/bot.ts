import { mkdir } from "node:fs/promises";
import path from "node:path";
import sdk from "matrix-bot-sdk";
import matrixCrypto from "@matrix-org/matrix-sdk-crypto-nodejs";
import type { ArchivalBotConfig } from "./config.js";
import type { ArchiveInput, ArchiveWriter } from "./archive.js";

// Both packages are CommonJS; the default import is their module.exports, so we
// destructure from it (robust under Node's ESM→CJS interop). bot-sdk re-exports
// the store-type enum only as a TYPE (elided at runtime), so the runtime value
// comes from the crypto package itself.
const { MatrixClient, MatrixAuth, SimpleFsStorageProvider, RustSdkCryptoStorageProvider } = sdk;
const { StoreType } = matrixCrypto;

/** The minimal shape we read off a timeline event (bot-sdk hands us `any`). */
interface RawTimelineEvent {
  event_id?: string;
  sender?: string;
  type?: string;
  content?: unknown;
  origin_server_ts?: number;
}

export interface BotLogger {
  info?: (message: string, ...rest: unknown[]) => void;
  error?: (message: string, ...rest: unknown[]) => void;
}

export interface RunningBot {
  client: InstanceType<typeof MatrixClient>;
  userId: string;
  stop: () => Promise<void>;
}

/** Whether a room is in the archiver's scope (null allowlist = every room). */
export function inScope(roomId: string, allowlist: string[] | null): boolean {
  return allowlist === null || allowlist.includes(roomId);
}

/**
 * Build an archive record from a (already-decrypted) timeline event. Pure — the
 * clock is injected so it's deterministic in tests; a real event always carries
 * `origin_server_ts` so the fallback is only for malformed input.
 */
export function recordFromEvent(
  roomId: string,
  event: RawTimelineEvent,
  encrypted: boolean,
  now: () => number = Date.now,
): ArchiveInput {
  const tsMs = typeof event.origin_server_ts === "number" ? event.origin_server_ts : now();
  return {
    ts: new Date(tsMs).toISOString(),
    roomId,
    eventId: event.event_id ?? "",
    sender: event.sender ?? "",
    type: event.type ?? "m.room.message",
    content: event.content ?? {},
    encrypted,
  };
}

/** Resolve a usable access token — either the configured one, or via a one-time password login. */
export async function resolveAccessToken(config: ArchivalBotConfig): Promise<string> {
  if (config.auth.kind === "token") return config.auth.accessToken;
  const auth = new MatrixAuth(config.homeserverUrl);
  const client = await auth.passwordLogin(config.auth.username, config.auth.password);
  return client.accessToken;
}

/**
 * Start the archival bot: log in, bring up the persistent crypto store (so it
 * legitimately receives Megolm keys as a declared room member), auto-join
 * in-scope invites, and append every decrypted message to the archive.
 *
 * `room.message` fires exactly once per message — bot-sdk decrypts E2EE events
 * internally and re-emits them as `m.room.message`, so we get plaintext for both
 * encrypted and unencrypted rooms without double-counting. Undecryptable events
 * are recorded as explicit markers rather than silently dropped, so archive gaps
 * are visible.
 */
export async function startBot(
  config: ArchivalBotConfig,
  archive: ArchiveWriter,
  log: BotLogger = console,
): Promise<RunningBot> {
  await mkdir(config.storageDir, { recursive: true });
  const accessToken = await resolveAccessToken(config);

  const storage = new SimpleFsStorageProvider(path.join(config.storageDir, "bot-state.json"));
  const crypto = new RustSdkCryptoStorageProvider(
    path.join(config.storageDir, "crypto"),
    StoreType.Sqlite,
  );
  const client = new MatrixClient(config.homeserverUrl, accessToken, storage, crypto);

  client.on("room.invite", (roomId: string) => {
    if (!config.autoJoin || !inScope(roomId, config.roomAllowlist)) return;
    void client.joinRoom(roomId).then(
      () => log.info?.(`[archival-bot] joined ${roomId}`),
      (e: unknown) => log.error?.(`[archival-bot] failed to join ${roomId}`, e),
    );
  });

  client.on("room.message", (roomId: string, event: RawTimelineEvent) => {
    if (!inScope(roomId, config.roomAllowlist) || typeof event.event_id !== "string") return;
    void (async () => {
      const encrypted = (await client.crypto?.isRoomEncrypted(roomId)) ?? false;
      await archive.append(recordFromEvent(roomId, event, encrypted));
    })().catch((e: unknown) => log.error?.(`[archival-bot] archive error in ${roomId}`, e));
  });

  client.on("room.failed_decryption", (roomId: string, event: RawTimelineEvent, err: unknown) => {
    if (!inScope(roomId, config.roomAllowlist)) return;
    const marker: RawTimelineEvent = {
      ...event,
      type: "m.room.encrypted",
      content: { decryption_failed: err instanceof Error ? err.message : String(err) },
    };
    void archive
      .append(recordFromEvent(roomId, marker, true))
      .catch((e: unknown) => log.error?.(`[archival-bot] archive error in ${roomId}`, e));
  });

  await client.start();
  const userId = await client.getUserId();
  log.info?.(`[archival-bot] online as ${userId}`);

  return {
    client,
    userId,
    stop: async () => {
      client.stop();
    },
  };
}
