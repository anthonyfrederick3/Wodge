/**
 * User-interactive-auth (UIA) SSO helpers (M6). Sensitive operations (device
 * sign-out, encryption reset) are UIA-guarded: the bare request 401s with a
 * challenge the client must satisfy. PASSWORD accounts echo the password back;
 * SSO accounts have no password, so they satisfy the `m.login.sso` stage by
 * opening Synapse's UIA-SSO fallback page in a popup, then retrying with just
 * the session id (the stage is marked complete server-side).
 *
 * These are pure readers over the 401 body (matrix-js-sdk exposes it on
 * `MatrixError.data`) + the fallback URL builder — everything that doesn't need
 * a live IdP, so it's fully unit-testable.
 */

interface UiaChallenge {
  session?: unknown;
  flows?: { stages?: unknown }[];
}

function uiaChallenge(err: unknown): UiaChallenge | undefined {
  const data = (err as { data?: unknown } | null | undefined)?.data;
  return typeof data === "object" && data !== null ? data : undefined;
}

/** The stages offered across all flows in a UIA challenge (empty if none/not UIA). */
function uiaStages(err: unknown): string[] {
  const flows = uiaChallenge(err)?.flows;
  if (!Array.isArray(flows)) return [];
  return flows.flatMap((flow) =>
    Array.isArray(flow.stages) ? flow.stages.filter((s): s is string => typeof s === "string") : [],
  );
}

/** Whether the challenge offers an `m.login.sso` stage (an SSO account's re-auth). */
export function uiaOffersSso(err: unknown): boolean {
  return uiaStages(err).includes("m.login.sso");
}

/** Whether the challenge offers an `m.login.password` stage. */
export function uiaOffersPassword(err: unknown): boolean {
  return uiaStages(err).includes("m.login.password");
}

/**
 * Synapse's UIA-SSO fallback URL for a challenge session — the page the client
 * opens in a popup so the user re-authenticates at the IdP. On completion the
 * server marks the session's SSO stage satisfied and the client retries the
 * operation with `{ session }` alone.
 */
export function uiaSsoFallbackUrl(baseUrl: string, session: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/_matrix/client/v3/auth/m.login.sso/fallback/web?session=${encodeURIComponent(session)}`;
}
