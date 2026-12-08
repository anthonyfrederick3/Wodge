import { createServer } from "node:http";
import { Pool } from "pg";
import { parseConfig } from "./config.js";
import { migrate } from "./migrate.js";
import { createStore } from "./store.js";
import { createTickets, verifyMatrixToken } from "./ticket.js";
import { createMembershipCheck } from "./membership.js";
import { createRoomConnector } from "./rooms.js";
import { createSubjectLookup } from "./subjects.js";
import { createGroupResolver } from "./groups.js";
import { createHandler } from "./server.js";
import type { Resolvers } from "./acl.js";

const loadDevEnv = async (): Promise<void> => {
  try {
    const { readFileSync } = await import("node:fs");
    const raw = readFileSync(new URL("../.env.dev", import.meta.url), "utf8");
    for (const line of raw.split("\n")) {
      const at = line.indexOf("=");
      if (at <= 0 || line.startsWith("#")) continue;
      const key = line.slice(0, at).trim();
      if (process.env[key] === undefined) process.env[key] = line.slice(at + 1).trim();
    }
  } catch {
    // No file: production, or dev before setup.
  }
};

const main = async (): Promise<void> => {
  await loadDevEnv();
  let config;
  try {
    config = parseConfig(process.env);
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }

  const pool = new Pool({ connectionString: config.databaseUrl });
  await migrate(pool);

  const store = createStore({ db: pool, key: config.atRestKey });
  const subjectLookup = createSubjectLookup({
    baseUrl: config.identityLinkUrl,
    callerKey: config.identityLinkKey,
  });
  const groupsForSubject = createGroupResolver({
    keycloakUrl: config.keycloakUrl,
    realm: config.keycloakRealm,
    clientId: config.keycloakClientId,
    clientSecret: config.keycloakClientSecret,
  });

  const resolvers: Resolvers = {
    isJoined: createMembershipCheck({
      homeserver: config.homeserver,
      serviceToken: config.serviceToken,
    }),
    // MXID -> verified subject -> groups. Never MXID -> groups directly: the
    // localpart is not the subject (spec §2.2), and no verified subject means no
    // group access (invariant 7.10).
    groupsOf: async (mxid) => {
      const subject = await subjectLookup(mxid);
      if (subject === null) return null;
      return groupsForSubject(subject);
    },
  };

  const handler = createHandler({
    store,
    tickets: createTickets(config.ticketKey),
    resolvers,
    connectRoom: createRoomConnector({
      homeserver: config.homeserver,
      serviceToken: config.serviceToken,
    }),
    verifyMatrixToken: (token) => verifyMatrixToken(config.homeserver, token),
    appOrigin: config.appOrigin,
    linkSharingEnabled: config.linkSharingEnabled,
    audit: (event) => console.log(JSON.stringify({ at: new Date().toISOString(), ...event })),
  });

  createServer((req, res) => {
    void handler(req, res);
  }).listen(config.port, () => {
    console.log(
      `workspace-gateway on :${config.port} (link sharing ${config.linkSharingEnabled ? "ON" : "off"})`,
    );
  });
};

void main();
