import { createAclBridge } from "chat-acl-bridge";
import { loadConfig } from "./config.js";
import { createForgejoAdmin } from "./forgejo-admin.js";
import { createIdentities } from "./identity.js";
import { createMemoryStore } from "./memory-store.js";
import { forward } from "./forward.js";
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

  return start({
    port: config.port,
    session: {
      verifyMatrixToken: (token) => bridge.verifyUserToken(token),
      identities,
      tickets,
      cookieName: config.cookieName,
      cookieSecure: config.cookieSecure,
      ttlMs: config.ticketTtlMs,
    },
    proxy: {
      tickets,
      identities,
      upstreamOrigin: config.upstreamOrigin,
      webauthHeader: config.webauthHeader,
      cookieName: config.cookieName,
      forward,
    },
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
