import sdk from "matrix-bot-sdk";
import { ArchiveWriter } from "./archive.js";
import { startBot } from "./bot.js";
import { ConfigError, parseConfig } from "./config.js";

const { LogService, LogLevel } = sdk;

/**
 * CLI entry point. Config comes entirely from the environment (see
 * `.env.example`), so running it on another homeserver is just a different set
 * of env vars — no code change. Exit codes: 2 = bad config, 1 = fatal runtime.
 */
async function main(): Promise<void> {
  let config;
  try {
    config = parseConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`[archival-bot] config error: ${e.message}`);
      console.error("[archival-bot] see archival-bot/.env.example for the full list.");
      process.exit(2);
    }
    throw e;
  }

  // bot-sdk logs every HTTP request at INFO — too chatty for a service; keep warnings+.
  LogService.setLevel(LogLevel.WARN);

  const archive = await ArchiveWriter.open(config.archivePath);
  const bot = await startBot(config, archive);
  console.log(
    `[archival-bot] archiving ${config.homeserverUrl} → ${config.archivePath} ` +
      `(chain head ${archive.headHash.slice(0, 23)}…)`,
  );
  if (config.roomAllowlist) {
    console.log(
      `[archival-bot] scope: ${String(config.roomAllowlist.length)} allow-listed room(s)`,
    );
  } else {
    console.log("[archival-bot] scope: every room it is invited to");
  }

  const shutdown = (): void => {
    console.log("[archival-bot] shutting down…");
    void bot.stop().finally(() => {
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e: unknown) => {
  console.error("[archival-bot] fatal:", e);
  process.exit(1);
});
