import { readFileSync } from "node:fs";
import { createAclBridge } from "chat-acl-bridge";
import { loadConfig } from "./config.js";
import { createForgejoAdmin } from "./forgejo-admin.js";
import { createIdentities } from "./identity.js";
import { createMemoryStore } from "./memory-store.js";
import { forward } from "./forward.js";
import { isRoomMember } from "./membership.js";
import { start } from "./server.js";
import { createTickets } from "./ticket.js";

/**
 * Composition, and nothing else — jam-sync and design-gateway are built the same
 * way. The bridge is constructed only for `verifyUserToken`; A1b's global view
 * needs no service token and grades no rooms (`capabilities`/`ttlMs` are required
 * by the type but unused by that method).
 */
export const main = (): { close: () => Promise<void> } => {
  const config = loadConfig();

  // Dev HTTPS: serve TLS when a locally-trusted cert is configured AND present.
  // If it's configured but not generated yet (run mkcert), fall back to http so
  // the gateway still boots rather than crashing on a missing file.
  let tls: { key: Buffer; cert: Buffer } | undefined;
  if (config.tlsCertFile !== undefined && config.tlsKeyFile !== undefined) {
    try {
      tls = { cert: readFileSync(config.tlsCertFile), key: readFileSync(config.tlsKeyFile) };
    } catch {
      tls = undefined;
    }
  }

  const bridge = createAclBridge({
    homeserver: config.homeserver,
    ttlMs: 60_000,
    capabilities: { managerPowerLevel: 50, editPowerLevel: 0 },
  });
  const tickets = createTickets({ key: config.ticketKey, ttlMs: config.ticketTtlMs });
  const admin = createForgejoAdmin({
    origin: config.upstreamOrigin,
    adminToken: config.adminToken,
    usernamePrefix: config.usernamePrefix,
  });
  const identities = createIdentities({ store: createMemoryStore(), admin });

  // Forge ACCESS GATE (audit S-01): wired ONLY when a room/space is configured.
  // Absent → undefined → the mint skips the gate and preserves the global view.
  // Present → admit only members of that room, proved with the user's OWN token
  // (no privileged creds), exactly as acl-bridge checks room state.
  const accessRoom = config.accessRoom;
  const checkForgeAccess =
    accessRoom === undefined
      ? undefined
      : (matrixToken: string, userId: string): Promise<boolean> =>
          isRoomMember(config.homeserver, matrixToken, accessRoom, userId);

  return start({
    port: config.port,
    session: {
      verifyMatrixToken: (token) => bridge.verifyUserToken(token),
      identities,
      tickets,
      cookieName: config.cookieName,
      cookieSecure: config.cookieSecure,
      ttlMs: config.ticketTtlMs,
      appOrigin: config.appOrigin,
      checkForgeAccess,
    },
    proxy: {
      tickets,
      identities,
      upstreamOrigin: config.upstreamOrigin,
      webauthHeader: config.webauthHeader,
      cookieName: config.cookieName,
      appOrigin: config.appOrigin,
      forgeOrigin: config.forgeOrigin,
      forward,
    },
    ...(tls ? { tls } : {}),
  });
};

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  try {
    main();
    // eslint-disable-next-line no-console
    console.log(`[forge-gateway] listening on :${process.env["PORT"] ?? "8790"}`);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("[forge-gateway] failed to start:", error);
    process.exitCode = 1;
  }
}
