import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The signed context the gateway hands upstream.
 *
 * There is exactly one thing Penpot needs to be told and cannot work out for
 * itself: which board scope a request belongs to. It needs it for one check —
 * `update-file` can embed a reference to another file's media, and Penpot copies
 * that media in. A native read check is not enough there, because the gateway
 * admits ONE Penpot profile to every board a user opens: a user with access to
 * boards A and B passes a native read check on B's media while editing A.
 *
 * Everything else stays at the gateway. This is deliberately the narrowest
 * possible channel — one fact, for one check.
 *
 * SIGNED, not merely internal-only. "It arrives on the internal network" is not
 * authentication: it assumes every process that can reach Penpot is honest, and
 * the entire point of the gateway is that Penpot is reachable from exactly one
 * place. A signature makes that an enforced property rather than a topology
 * assumption, and it survives someone later attaching a debug container to the
 * network.
 *
 * Bound to the whole request, not just the scope: audience, profile, root,
 * target file, method, expiry, and a request id. A context that named only the
 * scope could be lifted from one request and replayed on another by the same
 * user against a different file.
 */

export const SCOPE_CONTEXT_HEADER = "x-design-scope";

export interface ScopeContextClaims {
  /** Which Penpot deployment this is for. */
  readonly audience: string;
  readonly profileId: string;
  /** The board's file — the scope the media-copy check enforces. */
  readonly root: string;
  /** The file this particular request targets. */
  readonly targetFileId: string;
  readonly method: string;
  readonly requestId: string;
}

export interface ScopeContextConfig {
  readonly key: Buffer;
  readonly audience: string;
  /** How long a context is valid. Seconds: it is consumed by the request it rides. */
  readonly ttlMs: number;
  readonly now?: () => number;
  readonly randomId?: () => string;
}

export class ScopeContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopeContextError";
  }
}

const MIN_KEY_BYTES = 32;

interface Payload extends ScopeContextClaims {
  readonly exp: number;
}

export const createScopeContext = (config: ScopeContextConfig) => {
  if (config.key.length < MIN_KEY_BYTES) {
    throw new ScopeContextError(
      `scope context key must be at least ${String(MIN_KEY_BYTES)} bytes`,
    );
  }
  const now = config.now ?? Date.now;
  const randomId = config.randomId ?? (() => crypto.randomUUID());
  const sign = (body: string): string =>
    createHmac("sha256", config.key).update(body).digest().toString("base64url");

  return {
    /** Mint the header value for one request. */
    issue: (claims: Omit<ScopeContextClaims, "audience" | "requestId">): string => {
      const payload: Payload = {
        ...claims,
        audience: config.audience,
        requestId: randomId(),
        exp: now() + config.ttlMs,
      };
      const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      return `${body}.${sign(body)}`;
    },

    /**
     * Verify one. Present so the contract is executable and testable HERE, even
     * though the enforcing verifier lives in the fork — a signature format that
     * only one side can produce is a format nobody has checked.
     */
    verify: (value: string): ScopeContextClaims => {
      const cut = value.indexOf(".");
      if (cut <= 0 || cut === value.length - 1) throw new ScopeContextError("malformed context");
      const body = value.slice(0, cut);
      const expected = Buffer.from(sign(body), "utf8");
      const offered = Buffer.from(value.slice(cut + 1), "utf8");
      if (expected.length !== offered.length || !timingSafeEqual(expected, offered)) {
        throw new ScopeContextError("context signature does not verify");
      }
      let payload: Payload;
      try {
        payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload;
      } catch {
        throw new ScopeContextError("malformed context");
      }
      if (
        typeof payload.audience !== "string" ||
        typeof payload.profileId !== "string" ||
        typeof payload.root !== "string" ||
        typeof payload.targetFileId !== "string" ||
        typeof payload.method !== "string" ||
        typeof payload.requestId !== "string" ||
        typeof payload.exp !== "number"
      ) {
        throw new ScopeContextError("malformed context");
      }
      if (payload.audience !== config.audience) {
        throw new ScopeContextError("context is for another deployment");
      }
      if (payload.exp <= now()) throw new ScopeContextError("context has expired");
      return payload;
    },
  };
};

export type ScopeContext = ReturnType<typeof createScopeContext>;
