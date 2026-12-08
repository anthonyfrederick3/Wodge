import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import {
  authorize,
  AuthorizationUnavailable,
  RoomNotConnected,
  type Capability,
  type Principal,
  type Resolvers,
} from "./acl.js";
import { hashShareToken, mintShareToken } from "./crypto.js";
import type { Store } from "./store.js";
import type { WorkspaceClaims } from "./ticket.js";
import type { BearerTickets } from "chat-gateway-kit";

/**
 * The gateway's HTTP surface.
 *
 * Two rules run through every route here and are the reason the shape looks the
 * way it does:
 *
 * - **Release and write both authorise FRESH.** There is no authorization cache
 *   in this file, deliberately. A client holding a live edit session must stop
 *   being able to save the moment its grant is revoked; key rotation can cut off
 *   live collaboration, but only the gateway can stop a persisted write.
 * - **Failure is never denial.** `AuthorizationUnavailable` becomes a generic
 *   retryable 503, never a 403 — and the body says nothing about which principal
 *   kind was consulted, so it cannot become an oracle.
 */

export interface HandlerDeps {
  readonly store: Store;
  readonly tickets: BearerTickets<WorkspaceClaims>;
  readonly resolvers: Resolvers;
  readonly verifyMatrixToken: (token: string) => Promise<string | null>;
  readonly appOrigin: string;
  readonly linkSharingEnabled: boolean;
  readonly audit: (event: Record<string, unknown>) => void;
  readonly newId?: () => string;
  readonly connectRoom?: (roomId: string) => Promise<boolean>;
}

const json = (res: ServerResponse, code: number, body: unknown): void => {
  res.writeHead(code, {
    "content-type": "application/json",
    // The share token can ride in a fragment or a header; make sure no URL this
    // service hands back can leak one onward through a Referer.
    "referrer-policy": "no-referrer",
  });
  res.end(JSON.stringify(body));
};

const readBody = async (req: IncomingMessage, limit = 32 * 1024 * 1024): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Buffer);
    size += buf.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
};

const SERVER_NAME = /^[a-z0-9.-]+(:\d+)?$/i;

/**
 * Rejects any principal that cannot be evaluated safely (invariant 7.9).
 *
 * Grant and revoke parse SEPARATELY — `parseGrantPrincipal` and
 * `parseRevokePrincipal` below — because they disagree about exactly one thing and
 * getting it wrong is silent. On a grant a link has no token yet, so one is minted
 * and only its hash stored. On a revoke the caller names an EXISTING row by the
 * hash `listAcl` returned; minting there deletes a row that never existed and
 * reports success while the live link keeps working. That WAS the bug. A shared
 * boolean parameter would have left the two a single edit apart forever.
 */
function parsePrincipalCore(
  raw: unknown,
  linkSharingEnabled: boolean,
  mintLink: boolean,
): { principal: Principal; shareToken?: string } | { error: string } {
  if (typeof raw !== "object" || raw === null) return { error: "principal required" };
  const p = raw as { kind?: unknown; value?: unknown; domain?: unknown };
  const value = typeof p.value === "string" ? p.value : "";
  switch (p.kind) {
    case "user":
      if (!value.startsWith("@") || !value.includes(":")) return { error: "invalid mxid" };
      return { principal: { kind: "user", mxid: value } };
    case "room":
    case "space":
      if (!value.startsWith("!")) return { error: "invalid room id" };
      return { principal: { kind: p.kind, roomId: value } };
    case "domain":
      // A malformed domain would match nothing, or worse, everything.
      if (!SERVER_NAME.test(value)) return { error: "invalid server name" };
      return { principal: { kind: "domain", server: value } };
    case "idp-group":
      // Stable group IDs only. A name or path is mutable (invariant 7.11), and a
      // renamed group would silently re-point an existing grant.
      if (!/^[0-9a-f-]{36}$/i.test(value)) {
        return { error: "idp-group requires a stable group id, not a name or path" };
      }
      return { principal: { kind: "idp-group", groupId: value } };
    case "link": {
      if (!linkSharingEnabled) return { error: "link sharing is disabled for this deployment" };
      const domain = typeof p.domain === "string" && p.domain !== "" ? p.domain : undefined;
      // A link row's domain restriction gates access, so it gets the same
      // validation as a domain principal — an unparseable one cannot be evaluated.
      if (domain !== undefined && !SERVER_NAME.test(domain)) {
        return { error: "invalid server name for link restriction" };
      }
      if (!mintLink) {
        // Revoking: `value` is the stored hash from `listAcl`.
        if (value === "") return { error: "link row required" };
        return {
          principal:
            domain === undefined
              ? { kind: "link", tokenHash: value }
              : { kind: "link", tokenHash: value, domain },
        };
      }
      const token = mintShareToken();
      return {
        principal:
          domain === undefined
            ? { kind: "link", tokenHash: hashShareToken(token) }
            : { kind: "link", tokenHash: hashShareToken(token), domain },
        shareToken: token,
      };
    }
    default:
      return { error: "unknown principal kind" };
  }
}

/** Parse a principal being GRANTED. A link gets a freshly minted token. */
export function parseGrantPrincipal(
  raw: unknown,
  linkSharingEnabled: boolean,
): { principal: Principal; shareToken?: string } | { error: string } {
  return parsePrincipalCore(raw, linkSharingEnabled, true);
}

/** Parse a principal being REVOKED. A link is named by its stored hash; nothing is minted. */
export function parseRevokePrincipal(
  raw: unknown,
): { principal: Principal; shareToken?: string } | { error: string } {
  return parsePrincipalCore(raw, true, false);
}

export function createHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;

  const isJoinedConnecting = async (mxid: string, roomId: string): Promise<boolean> => {
    try {
      return await deps.resolvers.isJoined(mxid, roomId);
    } catch (err) {
      if (!(err instanceof RoomNotConnected) || deps.connectRoom === undefined) throw err;
      if (!(await deps.connectRoom(roomId))) throw err;
      return deps.resolvers.isJoined(mxid, roomId);
    }
  };

  const claimsFrom = (req: IncomingMessage): WorkspaceClaims | null => {
    const header = req.headers.authorization;
    if (header === undefined) return null;
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || token === undefined) return null;
    try {
      return deps.tickets.verify(token);
    } catch {
      return null;
    }
  };

  /** Fresh authorization for one document. Never cached. */
  const grade = async (
    docId: string,
    claims: WorkspaceClaims,
    required: Capability,
    linkToken: string | undefined,
  ) => {
    const doc = await deps.store.getDocument(docId);
    if (doc === null) return { doc: null, capability: null } as const;
    const rows = await deps.store.listAcl(docId);
    const capability = await authorize(
      doc,
      rows,
      {
        mxid: claims.userId,
        ...(linkToken === undefined ? {} : { linkTokenHash: hashShareToken(linkToken) }),
      },
      required,
      deps.resolvers,
    );
    return { doc, capability } as const;
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://internal");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (path === "/health") return json(res, 200, { ok: true });

    // ── Session mint: the ONLY place a Matrix token is accepted ────────────────
    if (path === "/workspace/_gateway/session" && method === "POST") {
      const header = req.headers.authorization;
      const token = header?.startsWith("Bearer ") === true ? header.slice(7) : undefined;
      if (token === undefined) return json(res, 401, { error: "matrix bearer required" });
      let userId: string | null;
      try {
        userId = await deps.verifyMatrixToken(token);
      } catch {
        return json(res, 503, { error: "authorization unavailable" });
      }
      if (userId === null) return json(res, 401, { error: "invalid matrix token" });
      const issued = deps.tickets.issue({ userId });
      deps.audit({ event: "session.mint", userId });
      return json(res, 200, { ticket: issued.token, expiresAt: issued.expiresAt });
    }

    const claims = claimsFrom(req);
    if (claims === null) return json(res, 401, { error: "ticket required" });

    try {
      // ── Create ──────────────────────────────────────────────────────────────
      if (path === "/workspace/docs" && method === "POST") {
        const body = JSON.parse((await readBody(req, 64 * 1024)).toString()) as {
          kind?: string;
          title?: string;
          sessionKey?: string;
        };
        if (!["doc", "sheet", "slide", "form"].includes(body.kind ?? "")) {
          return json(res, 400, { error: "kind must be doc, sheet, slide or form" });
        }
        const docId = newId();
        await deps.store.createDocument({
          docId,
          ownerMxid: claims.userId,
          kind: body.kind as string,
          title: body.title ?? "Untitled",
          sessionKey: body.sessionKey ?? "",
        });
        deps.audit({ event: "doc.create", docId, userId: claims.userId });
        return json(res, 201, { docId, kind: body.kind, title: body.title ?? "Untitled" });
      }

      // ── List: owned + anything the ACL actually grants ───────────────────────
      if (path === "/workspace/docs" && method === "GET") {
        // `?room=` filters to documents SHARED INTO that room. It has to be
        // evaluated here: only an owner may read an ACL, so a client could never
        // work out which documents a room holds for a non-owner.
        const roomFilter = url.searchParams.get("room");
        // A room's document list is for that room's MEMBERS. Without this, a caller
        // who can see a document by some other route (a domain grant, say) could ask
        // `?room=!sensitive` and learn the document is shared into a room they are
        // not in — an association oracle over room metadata, even though it leaks no
        // document they could not already open.
        if (roomFilter !== null) {
          let joined: boolean;
          try {
            joined = await isJoinedConnecting(claims.userId, roomFilter);
          } catch {
            return json(res, 503, { error: "authorization unavailable" });
          }
          if (!joined) return json(res, 403, { error: "forbidden" });
        }
        const domain = claims.userId.slice(claims.userId.indexOf(":") + 1);
        const owned = await deps.store.listOwned(claims.userId);
        const candidates = await deps.store.listCandidates(claims.userId, domain);
        const seen = new Set<string>();
        const visible: typeof owned = [];
        const sharedIntoRoom = async (docId: string): Promise<boolean> => {
          if (roomFilter === null) return true;
          const rows = await deps.store.listAcl(docId);
          return rows.some(
            (r) =>
              (r.principal.kind === "room" || r.principal.kind === "space") &&
              r.principal.roomId === roomFilter,
          );
        };
        for (const d of owned) {
          if (await sharedIntoRoom(d.docId)) {
            seen.add(d.docId);
            visible.push(d);
          }
        }
        for (const c of candidates) {
          if (seen.has(c.docId) || c.ownerMxid === claims.userId) continue;
          const rows = await deps.store.listAcl(c.docId);
          // A listing is not a release, so a cached grade would be acceptable
          // here — but there is no cache, so this is fresh too.
          let cap;
          try {
            cap = await authorize(c, rows, { mxid: claims.userId }, "view", deps.resolvers);
          } catch (err) {
            if (err instanceof RoomNotConnected) continue;
            throw err;
          }
          if (cap === null) continue;
          if (!(await sharedIntoRoom(c.docId))) continue;
          seen.add(c.docId);
          visible.push(c);
        }
        return json(res, 200, {
          documents: visible.map((d) => ({
            docId: d.docId,
            kind: d.kind,
            title: d.title,
            lifecycle: d.lifecycle,
            owner: d.ownerMxid,
            updatedAt: d.updatedAt,
          })),
        });
      }

      const docMatch = /^\/workspace\/docs\/([^/]+)(\/acl|\/session-key)?$/.exec(path);
      if (docMatch === null) return json(res, 404, { error: "not found" });
      const docId = decodeURIComponent(docMatch[1] as string);
      const suffix = docMatch[2];
      const isAcl = suffix === "/acl";
      const isSessionKey = suffix === "/session-key";
      // The share token arrives in a HEADER, never a path or query string, so it
      // cannot reach access logs or a Referer (spec §2.3).
      const linkToken = req.headers["x-workspace-share-token"];
      const link = typeof linkToken === "string" ? linkToken : undefined;

      // ── Rename / archive: owner only ────────────────────────────────────────
      if (method === "PATCH") {
        const doc = await deps.store.getDocument(docId);
        if (doc === null) return json(res, 404, { error: "not found" });
        // Not a capability check: an `edit` grant is permission to change the
        // document's CONTENT, not its identity or its existence.
        if (doc.ownerMxid !== claims.userId) return json(res, 403, { error: "owner only" });
        const body = JSON.parse((await readBody(req, 64 * 1024)).toString()) as {
          title?: unknown;
          lifecycle?: unknown;
        };
        if (typeof body.title === "string" && body.title.trim() !== "") {
          await deps.store.rename(docId, body.title.trim());
        }
        if (
          body.lifecycle === "archived" ||
          body.lifecycle === "active" ||
          body.lifecycle === "deleted"
        ) {
          await deps.store.setLifecycle(docId, body.lifecycle);
        }
        deps.audit({ event: "doc.update", docId, actor: claims.userId });
        return json(res, 200, { updated: true });
      }

      // ── Session key: CryptPad generated one; adopt or converge ──────────────
      if (isSessionKey) {
        if (method !== "POST") return json(res, 405, { error: "method not allowed" });
        const { doc, capability } = await grade(docId, claims, "edit", link);
        if (doc === null) return json(res, 404, { error: "not found" });
        // Setting the key IS a write — a viewer must not be able to rotate it.
        if (capability !== "edit") return json(res, 403, { error: "forbidden" });
        const body = JSON.parse((await readBody(req, 64 * 1024)).toString()) as {
          key?: unknown;
          expected?: unknown;
        };
        if (typeof body.key !== "string" || body.key === "") {
          return json(res, 400, { error: "key required" });
        }
        const expected = typeof body.expected === "string" ? body.expected : null;
        const inForce = await deps.store.casSessionKey(docId, body.key, expected);
        deps.audit({ event: "doc.session-key", docId, userId: claims.userId });
        return json(res, 200, { sessionKey: inForce });
      }

      // ── ACL management: owner only ──────────────────────────────────────────
      if (isAcl) {
        const doc = await deps.store.getDocument(docId);
        if (doc === null) return json(res, 404, { error: "not found" });
        // Invariant 7.9. Checked against ownerMxid, not against a capability:
        // an `edit` grant must not let a grantee re-share.
        if (doc.ownerMxid !== claims.userId) return json(res, 403, { error: "owner only" });

        if (method === "GET") return json(res, 200, { acl: await deps.store.listAcl(docId) });

        if (method === "POST") {
          const body = JSON.parse((await readBody(req, 64 * 1024)).toString()) as {
            principal?: unknown;
            capability?: unknown;
          };
          const cap = body.capability === "edit" ? "edit" : "view";
          const parsed = parseGrantPrincipal(body.principal, deps.linkSharingEnabled);
          if ("error" in parsed) return json(res, 400, { error: parsed.error });
          // A link is VIEW-ONLY. An edit link would have to carry its token on every
          // save and key registration, widening where the secret travels for the
          // riskiest audience there is. Refused rather than half-supported.
          if (parsed.principal.kind === "link" && cap === "edit") {
            return json(res, 400, { error: "a link can only grant view access" });
          }
          if (
            deps.connectRoom !== undefined &&
            (parsed.principal.kind === "room" || parsed.principal.kind === "space")
          ) {
            let connected: boolean;
            try {
              connected = await deps.connectRoom(parsed.principal.roomId);
            } catch {
              return json(res, 503, { error: "authorization unavailable" });
            }
            if (!connected) {
              return json(res, 409, { error: "the documents service is not in that room" });
            }
          }
          await deps.store.grant(docId, parsed.principal, cap, claims.userId);
          deps.audit({
            event: "acl.grant",
            docId,
            actor: claims.userId,
            kind: parsed.principal.kind,
            capability: cap,
          });
          // The token is returned ONCE, to the owner who created it. Only its
          // hash is stored, so it can never be recovered from the database.
          return json(res, 201, {
            granted: parsed.principal.kind,
            capability: cap,
            ...(parsed.shareToken === undefined ? {} : { shareToken: parsed.shareToken }),
          });
        }

        if (method === "DELETE") {
          const body = JSON.parse((await readBody(req, 64 * 1024)).toString()) as {
            principal?: unknown;
          };
          // The caller names an existing row by its stored hash; nothing is minted.
          const parsed = parseRevokePrincipal(body.principal);
          if ("error" in parsed) return json(res, 400, { error: parsed.error });
          await deps.store.revoke(docId, parsed.principal, claims.userId);
          deps.audit({ event: "acl.revoke", docId, actor: claims.userId });
          return json(res, 200, { revoked: true });
        }
        return json(res, 405, { error: "method not allowed" });
      }

      // ── Open: content + the key for the granted capability. FRESH. ──────────
      if (method === "GET") {
        // Two graded passes, deliberately.
        //
        // `authorize` stops as soon as the requested level is satisfied, so grading
        // for "view" alone would report `view` to someone whose group row grants
        // `edit` — a read-only editor for someone entitled to write. But grading
        // only for "edit" is worse: it makes the IdP decide whether a caller with a
        // plain `domain:view` row can open the document at all, so an IdP outage
        // would withhold access that never depended on it.
        //
        // So: establish access at "view" first (which consults the IdP only if
        // nothing else grants it), then ATTEMPT an upgrade. An upgrade that cannot
        // be determined leaves the caller at view rather than failing the request —
        // the only cost of an outage is a read-only editor, not a closed door.
        const base = await grade(docId, claims, "view", link);
        if (base.doc === null) return json(res, 404, { error: "not found" });
        let doc = base.doc;
        let capability = base.capability;
        if (capability === "view") {
          try {
            const upgraded = await grade(docId, claims, "edit", link);
            // Pass 2 is FRESHER than pass 1, so a definite "no" from it wins. If the
            // owner revoked, or deleted the document, between the two reads, we are
            // holding a newer denial than the grant we were about to act on —
            // discarding it would release content and a session key to someone whose
            // access had just been taken away.
            if (upgraded.doc === null) return json(res, 404, { error: "not found" });
            if (upgraded.capability === null) {
              deps.audit({ event: "doc.open.denied", docId, userId: claims.userId });
              return json(res, 403, { error: "forbidden" });
            }
            doc = upgraded.doc;
            capability = upgraded.capability;
          } catch (err) {
            // ANY undetermined authorization during the upgrade degrades to view —
            // and that deliberately includes a homeserver failure re-checking a room
            // row, not just an IdP failure, because `authorize` raises the same type
            // for both. That is safe here and only here: pass 1 already established
            // view from rows that did not need the failing dependency, so the cost is
            // a read-only editor. It is NOT a general rule — an undetermined
            // authorization anywhere else is a 503.
            //
            // Everything else (a store error, a bug) is a real failure and goes to
            // the outer handler rather than becoming a silent downgrade.
            if (!(err instanceof AuthorizationUnavailable)) throw err;
          }
        }
        if (doc === null) return json(res, 404, { error: "not found" });
        if (capability === null) {
          deps.audit({ event: "doc.open.denied", docId, userId: claims.userId });
          return json(res, 403, { error: "forbidden" });
        }
        const content = await deps.store.getContent(docId);
        const sessionKey = await deps.store.getSessionKey(docId);
        deps.audit({ event: "doc.open", docId, userId: claims.userId, capability });
        return json(res, 200, {
          docId,
          title: doc.title,
          kind: doc.kind,
          capability,
          sessionKey,
          content: content === null ? null : content.toString("base64"),
        });
      }

      // ── Save: requires edit, FRESH on every write ───────────────────────────
      if (method === "PUT") {
        const { doc, capability } = await grade(docId, claims, "edit", link);
        if (doc === null) return json(res, 404, { error: "not found" });
        // Freshness on release alone would let a revoked client keep saving for
        // as long as it held its editor open (Codex round 3).
        if (capability !== "edit") {
          deps.audit({ event: "doc.save.denied", docId, userId: claims.userId });
          return json(res, 403, { error: "forbidden" });
        }
        const body = await readBody(req);
        await deps.store.putContent(docId, body);
        deps.audit({ event: "doc.save", docId, userId: claims.userId, bytes: body.length });
        return json(res, 200, { saved: true });
      }

      return json(res, 405, { error: "method not allowed" });
    } catch (err) {
      if (err instanceof AuthorizationUnavailable) {
        deps.audit({ event: "authz.unavailable", docId: path });
        // Generic on purpose: a specific body would tell the caller which
        // principal kind was being consulted (Codex round 4).
        return json(res, 503, { error: "authorization unavailable" });
      }
      if (err instanceof SyntaxError) return json(res, 400, { error: "malformed body" });
      if (err instanceof Error && err.message === "body too large") {
        return json(res, 413, { error: "body too large" });
      }
      deps.audit({ event: "error", message: String(err) });
      return json(res, 500, { error: "internal error" });
    }
  };
}
