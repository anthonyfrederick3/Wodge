import { createHash } from "node:crypto";
import { createAclBridge } from "chat-acl-bridge";
import { scopeOf } from "board-identity";
import type { GrantLike } from "./grant.js";
import {
  createIdentities,
  type IdentityStore,
  type PenpotAdmin,
  type PenpotIdentity,
} from "./identity.js";
import type { MintDeps } from "./mint.js";
import { createProvisioner, ProvisioningError } from "./provisioning.js";
import type { ProxyDeps } from "./proxy.js";
import { createScopeContext } from "./scope-context.js";
import { start } from "./server.js";
import { createTickets } from "./ticket.js";

/**
 * Composition, and nothing else — jam-sync's server.ts is built the same way.
 *
 * Every decision this gateway makes lives in a module that is tested without a
 * socket, a Penpot, or a homeserver. What remains here is construction order,
 * configuration reading, and the three integration points that only a running
 * Penpot can satisfy: provisioning a profile, admitting it to a file, and
 * resolving which file a media id belongs to. Each is a shared-key call to an
 * internal-only fork endpoint, never reachable from a client.
 */

// --- Configuration -----------------------------------------------------------

const required = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`missing required environment variable ${name}`);
  }
  return value;
};

const optionalInt = (name: string, fallback: number): number => {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) throw new Error(`${name} must be an integer`);
  return parsed;
};

/** A signing key, base64, refused below 32 bytes — the same floor the ticket uses. */
const requiredKey = (name: string): Buffer => {
  const key = Buffer.from(required(name), "base64");
  if (key.length < 32) throw new Error(`${name} must decode to at least 32 bytes of base64`);
  return key;
};

// --- board → Penpot file -----------------------------------------------------

/**
 * The namespace under which a board id becomes a Penpot file id.
 *
 * Deterministic (UUIDv5): the same board resolves to the same file on every
 * call, from any replica, with no shared state to keep coherent. The mapping is
 * a fact rather than a row, which is why `mappingVersion` is a constant here —
 * there is no remap to detect while the derivation is fixed. If a board ever
 * needs to point at a different file, this becomes a lookup and the version
 * starts moving; the gateway already compares it on every request.
 */
const BOARD_FILE_NAMESPACE = "b9d5e0c7-1f2a-5b3c-8d4e-6f7a8b9c0d1e";
const MAPPING_VERSION = "v1";

const uuidV5 = (name: string, namespace: string): string => {
  const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
  const digest = createHash("sha1").update(ns).update(name, "utf8").digest().subarray(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x50; // version 5
  digest[8] = (digest[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = digest.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const fileIdForBoard = (boardId: string): string => uuidV5(boardId, BOARD_FILE_NAMESPACE);

// --- The internal, shared-key fork endpoints ---------------------------------

interface AdminClientConfig {
  readonly origin: string;
  readonly sharedKey: string;
  readonly fetchImpl: typeof fetch;
}

/**
 * The Penpot-side provisioning surface. Three POSTs behind `x-shared-key`, mounted
 * on the backend's internal-only management network — a client has no route to
 * them. This is the honest place for "create a profile and mint a credential for
 * it": Penpot ships no public API for it precisely because that would be an
 * account-takeover primitive.
 */
const createPenpotAdmin = (config: AdminClientConfig): PenpotAdmin => {
  const post = async (path: string, body: unknown): Promise<unknown> => {
    const response = await config.fetchImpl(`${config.origin}${path}`, {
      method: "POST",
      // Accept JSON explicitly: without it Penpot answers in transit
      // (application/transit+json, kebab keys), and JSON.parse of that array is
      // not the {profileId, token} object this client reads. With it, Penpot's
      // JSON writer camelCases the keys to exactly the shape below.
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-shared-key": config.sharedKey,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path} answered ${String(response.status)}`);
    return response.json();
  };
  return {
    provision: async (matrixUserId: string): Promise<PenpotIdentity> => {
      const body = (await post("/design-admin/provision", { "external-id": matrixUserId })) as {
        profileId?: unknown;
        token?: unknown;
      };
      if (typeof body.profileId !== "string" || typeof body.token !== "string") {
        throw new Error("provision returned no profile id or token");
      }
      return { profileId: body.profileId, credential: body.token };
    },
    admit: async (profileId: string, fileId: string) => {
      // Kebab keys: Penpot's JSON parser kebab-cases keys, and sending them
      // pre-kebabed avoids depending on its camel->kebab conversion.
      const body = (await post("/design-admin/admit", {
        "profile-id": profileId,
        "file-id": fileId,
      })) as { fileId?: unknown; pageId?: unknown; teamId?: unknown };
      if (
        typeof body.fileId !== "string" ||
        typeof body.pageId !== "string" ||
        typeof body.teamId !== "string"
      ) {
        throw new Error("admit returned no mount target");
      }
      return { fileId: body.fileId, pageId: body.pageId, teamId: body.teamId };
    },
  };
};

/** Resolve which file a media id belongs to, for the asset ownership check. */
const createMediaOwnerResolver = (config: AdminClientConfig) => {
  // /assets/by-file-media-id/<id>[/thumbnail] and /assets/by-id/<id>.
  const idFrom = (assetPath: string): string | undefined => {
    const match = /\/assets\/(?:by-file-media-id|by-id)\/([0-9a-f-]{36})/.exec(assetPath);
    return match?.[1];
  };
  return async (assetPath: string): Promise<string | undefined> => {
    const id = idFrom(assetPath);
    if (id === undefined) return undefined;
    const response = await config.fetchImpl(`${config.origin}/design-admin/media-owner?id=${id}`, {
      headers: { accept: "application/json", "x-shared-key": config.sharedKey },
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { fileId?: unknown };
    return typeof body.fileId === "string" ? body.fileId : undefined;
  };
};

// --- In-memory identity store ------------------------------------------------

/**
 * The Matrix-user → Penpot-identity cache.
 *
 * In-memory is sufficient because provisioning is idempotent and deterministic:
 * a cold replica re-provisions the same profile the fork endpoint already has,
 * and gets the same profile id back. The only thing lost on restart is the cached
 * session token, which is re-minted on next use. A shared store becomes worth it
 * only if session-mint cost matters at scale — it does not yet.
 */
const createMemoryStore = (): IdentityStore => {
  const identities = new Map<string, PenpotIdentity>();
  return {
    lookup: async (matrixUserId: string) => identities.get(matrixUserId),
    save: async (matrixUserId: string, identity: PenpotIdentity) => {
      identities.set(matrixUserId, identity);
    },
  };
};

// --- Wiring ------------------------------------------------------------------

export const main = (): { close: () => Promise<void> } => {
  const fetchImpl = fetch;

  const homeserver = required("HOMESERVER_URL");
  const serviceToken = required("MATRIX_SERVICE_TOKEN");
  const aclTtlMs = optionalInt("ACL_TTL_MS", 60_000);

  const bridge = createAclBridge({
    homeserver,
    ttlMs: aclTtlMs,
    serviceToken,
    capabilities: {
      managerPowerLevel: optionalInt("MANAGER_POWER_LEVEL", 50),
      editPowerLevel: optionalInt("EDIT_POWER_LEVEL", 0),
    },
  });

  const tickets = createTickets({
    key: requiredKey("TICKET_KEY"),
    ttlMs: optionalInt("TICKET_TTL_MS", 120_000),
  });

  const scopeContext = createScopeContext({
    key: requiredKey("SCOPE_CONTEXT_KEY"),
    audience: required("SCOPE_CONTEXT_AUDIENCE"),
    ttlMs: optionalInt("SCOPE_CONTEXT_TTL_MS", 30_000),
  });

  const upstreamOrigin = required("UPSTREAM_ORIGIN");
  const adminConfig: AdminClientConfig = {
    origin: upstreamOrigin,
    sharedKey: required("PENPOT_SHARED_KEY"),
    fetchImpl,
  };
  const admin = createPenpotAdmin(adminConfig);
  const assetOwner = createMediaOwnerResolver(adminConfig);
  const identities = createIdentities({ store: createMemoryStore(), admin });

  const roomOf = (boardId: string): string | null => scopeOf(boardId);

  // Accepts the invite Chat sends when a room's first design board is created,
  // and sweeps for missed invites in the background. Its own principal — never
  // the jam relay's token — so the two services stay independently revocable.
  const provisioner = createProvisioner({
    homeserver,
    serviceToken,
    recoveryIntervalMs: optionalInt("DESIGN_INVITE_RECOVERY_MS", 30_000),
    // eslint-disable-next-line no-console
    log: (message) => console.info(message),
  });

  /**
   * A 403 on state the SERVICE reads means the service is not in the room — it
   * has an invite it has not accepted, or none at all. Distinguished from a
   * transient `unavailable` (429/5xx) so only the former triggers a join.
   */
  const isServiceLockedOut = (cause: unknown): boolean =>
    typeof cause === "object" &&
    cause !== null &&
    (cause as { code?: unknown }).code === "unavailable" &&
    (cause as { status?: unknown }).status === 403;

  const grade = async (
    userId: string,
    boardId: string,
    opts: { fresh: boolean },
  ): Promise<GrantLike | null> => {
    const roomId = scopeOf(boardId);
    if (roomId === null) return null;
    try {
      return await bridge.canAccessAsUser(userId, boardId, roomId, { fresh: opts.fresh });
    } catch (cause) {
      // The service could not read the room's state: it is not a member. Accept a
      // pending invite (one join, shared across concurrent first-opens) and
      // re-grade once. No invite to accept is a distinct, retryable "not yet
      // provisioned" — surfaced as such by the mint, never as a blanket 503.
      if (!isServiceLockedOut(cause)) throw cause;
      const outcome = await provisioner.ensureJoined(roomId);
      if (outcome !== "joined") throw new ProvisioningError(roomId);
      return await bridge.canAccessAsUser(userId, boardId, roomId, { fresh: true });
    }
  };

  const credentialFor = async (userId: string): Promise<string> =>
    (await identities.forUser(userId)).credential;
  const profileFor = async (userId: string): Promise<string> =>
    (await identities.forUser(userId)).profileId;

  const mint: MintDeps = {
    tickets,
    identities,
    verifyMatrixToken: (token) => bridge.verifyUserToken(token),
    grade: async (userId, boardId) => {
      const grant = await grade(userId, boardId, { fresh: true });
      // mint requires a grant; a board that names no room has already been
      // refused by roomOf in the handler, so null here is a genuine "no access".
      if (grant === null) throw new Error("board names no room");
      return grant;
    },
    roomOf,
    resolveBoard: async (boardId) => ({
      fileId: fileIdForBoard(boardId),
      mappingVersion: MAPPING_VERSION,
    }),
  };

  const proxy: ProxyDeps = {
    tickets,
    grade,
    mappingVersion: async () => MAPPING_VERSION,
    roomOf,
    credentialFor,
    profileFor,
    scopeContext,
    forward: async ({ rpcMethod, method, query, headers, body }) => {
      // The one place the gateway speaks HTTP to Penpot. Path is reconstructed
      // from the method; the scheme (transit vs json) is the client's, passed
      // through unchanged so payloads are never re-encoded (the capture-test
      // property).
      const search = query.toString();
      const url = `${upstreamOrigin}/api/rpc/command/${rpcMethod}${search === "" ? "" : `?${search}`}`;
      const response = await fetchImpl(url, {
        method,
        headers: headers as Record<string, string>,
        ...(method === "GET" || method === "HEAD" ? {} : { body }),
      });
      const responseHeaders: Record<string, string | string[]> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value;
      });
      return { status: response.status, headers: responseHeaders, body: await response.text() };
    },
  };

  const server = start({
    port: optionalInt("PORT", 8789),
    mint,
    proxy,
    upstreamOrigin,
    upstreamWsOrigin: required("UPSTREAM_WS_ORIGIN"),
    ...(process.env["WS_REVALIDATE_MS"] === undefined
      ? {}
      : { wsRevalidateMs: optionalInt("WS_REVALIDATE_MS", 60_000) }),
    assetOwner,
  });

  // Sweep for pending invites in the background so a room recovers even without
  // mint traffic; stopped with the server so a clean shutdown leaves no timer.
  provisioner.startRecovery();
  return {
    close: async (): Promise<void> => {
      provisioner.stopRecovery();
      await server.close();
    },
  };
};

// Entry point. The dynamic-import guard keeps this file importable by tests
// without binding a port.
if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  try {
    main();
    // eslint-disable-next-line no-console
    console.log(`[design-gateway] listening on :${process.env["PORT"] ?? "8789"}`);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("[design-gateway] failed to start:", error);
    process.exitCode = 1;
  }
}
