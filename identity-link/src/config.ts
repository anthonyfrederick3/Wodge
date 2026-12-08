import { required, requiredKey } from "chat-gateway-kit";

/**
 * Every value is REQUIRED with no default.
 *
 * A default would be worse than a crash here. `authProvider` in particular: a
 * wrong value matches no `external_ids` entry, so every lookup returns `null`,
 * so every user loses group access — silently, looking exactly like "nobody is
 * in any group". A process that refuses to start says what is wrong.
 */
export interface Config {
  readonly homeserver: string;
  readonly adminToken: string;
  readonly authProvider: string;
  readonly issuer: string;
  readonly callerKey: Buffer;
  readonly port: number;
}

export function parseConfig(env: NodeJS.ProcessEnv): Config {
  return {
    homeserver: required(env, "CHAT_IDENTITY_LINK_HOMESERVER"),
    adminToken: required(env, "CHAT_IDENTITY_LINK_ADMIN_TOKEN"),
    authProvider: required(env, "CHAT_IDENTITY_LINK_AUTH_PROVIDER"),
    issuer: required(env, "CHAT_IDENTITY_LINK_ISSUER"),
    callerKey: requiredKey(env, "CHAT_IDENTITY_LINK_CALLER_KEY"),
    port: Number.parseInt(env["CHAT_IDENTITY_LINK_PORT"] ?? "8791", 10),
  };
}
