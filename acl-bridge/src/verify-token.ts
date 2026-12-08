/**
 * Minimal shape of `fetch` this package needs.
 *
 * Injected rather than imported so tests need no network and no global stubbing,
 * and so a caller can supply an instrumented or proxied client.
 */
import { AclError } from "./errors.js";

export type FetchLike = (
  url: string,
  init?: { headers: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * Resolves an access token to the user it belongs to, by asking the homeserver.
 *
 * **This service holds no privileged credentials.** Every check it makes is one
 * the caller could have made themselves with their own token, so the homeserver
 * remains the authority and a compromise here grants no access the attacker did
 * not already have.
 *
 * The token travels in the `Authorization` header, never the URL: query strings
 * are recorded by access logs, proxies and browser history.
 *
 * **Only 401 means the token is bad.** Any other non-OK status throws a
 * distinguishable "unavailable" error: a caller that treats every failure as
 * an invalid token will sign the user out because the homeserver was briefly
 * rate-limiting or restarting.
 */
export const verifyToken = async (
  homeserver: string,
  token: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<string> => {
  const res = await fetchImpl(`${homeserver}/_matrix/client/v3/account/whoami`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    if (res.status === 401) {
      throw new AclError("invalid-token", "Invalid token", 401);
    }
    throw new AclError(
      "unavailable",
      `Cannot verify token: homeserver returned ${String(res.status)}`,
      res.status,
    );
  }

  // Validated, not cast. A homeserver response is untrusted input, and a cast
  // would let a malformed body become a user identity everything downstream
  // trusts.
  const body: unknown = await res.json();
  const userId =
    typeof body === "object" && body !== null ? (body as { user_id?: unknown }).user_id : undefined;
  if (typeof userId !== "string" || userId === "") {
    throw new AclError("malformed-response", "Invalid token: no usable user_id in whoami response");
  }
  return userId;
};
