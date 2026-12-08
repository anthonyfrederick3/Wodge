import { required, requiredKey, optional, optionalBool } from "chat-gateway-kit";

/**
 * Config is required-with-no-default wherever a wrong value would fail SILENTLY
 * rather than loudly. Link sharing is the exception: it defaults OFF, because
 * spec §2.3 makes it a deployment decision an AO may forbid outright, and a
 * default-on would enable it by omission.
 */
export interface Config {
  readonly databaseUrl: string;
  readonly atRestKey: Buffer;
  readonly ticketKey: Buffer;
  readonly homeserver: string;
  readonly serviceToken: string;
  readonly identityLinkUrl: string;
  readonly identityLinkKey: Buffer;
  readonly keycloakUrl: string;
  readonly keycloakRealm: string;
  readonly keycloakClientId: string;
  readonly keycloakClientSecret: string;
  readonly appOrigin: string;
  readonly linkSharingEnabled: boolean;
  readonly port: number;
}

export function parseConfig(env: NodeJS.ProcessEnv): Config {
  return {
    databaseUrl: required(env, "CHAT_WORKSPACE_DATABASE_URL"),
    atRestKey: requiredKey(env, "CHAT_WORKSPACE_AT_REST_KEY"),
    ticketKey: requiredKey(env, "CHAT_WORKSPACE_TICKET_KEY"),
    homeserver: required(env, "CHAT_WORKSPACE_HOMESERVER"),
    serviceToken: required(env, "CHAT_WORKSPACE_SERVICE_TOKEN"),
    identityLinkUrl: required(env, "CHAT_WORKSPACE_IDENTITY_LINK_URL"),
    identityLinkKey: requiredKey(env, "CHAT_WORKSPACE_IDENTITY_LINK_KEY"),
    keycloakUrl: required(env, "CHAT_WORKSPACE_KEYCLOAK_URL"),
    keycloakRealm: required(env, "CHAT_WORKSPACE_KEYCLOAK_REALM"),
    keycloakClientId: required(env, "CHAT_WORKSPACE_KEYCLOAK_CLIENT_ID"),
    keycloakClientSecret: required(env, "CHAT_WORKSPACE_KEYCLOAK_CLIENT_SECRET"),
    appOrigin: required(env, "CHAT_WORKSPACE_APP_ORIGIN"),
    // Default OFF — an AO may forbid link sharing entirely (spec §9.4).
    linkSharingEnabled: optionalBool(env, "CHAT_WORKSPACE_LINK_SHARING", false),
    port: Number.parseInt(optional(env, "CHAT_WORKSPACE_PORT", "8792"), 10),
  };
}
