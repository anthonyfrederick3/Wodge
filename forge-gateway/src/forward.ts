/**
 * The one place the gateway speaks HTTP to the private Forgejo. Written as a
 * function of values (method, path, headers, body) so the transport is testable
 * with a fake `fetch` — mirroring design-gateway's `forward`. Header filtering
 * and the server-side identity injection happen in the handler (A1b), before
 * this runs; here we only carry bytes — and Forgejo carries BINARY bytes (git
 * packfiles, archives, LFS objects, images, gzip), so the body is a `Buffer`
 * end to end, never a string.
 */
export interface ForwardRequest {
  readonly method: string;
  /** Path + query as it should hit the upstream, e.g. `/api/v1/repos/search?q=x`. */
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body?: Buffer | undefined;
}

export interface ForwardResponse {
  readonly status: number;
  /** `set-cookie` is a `string[]` so Forgejo's multiple session cookies survive. */
  readonly headers: Record<string, string | string[]>;
  readonly body: Buffer;
}

export const forward = async (
  upstreamOrigin: string,
  request: ForwardRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<ForwardResponse> => {
  const url = `${upstreamOrigin}${request.path}`;
  // GET/HEAD carry no body; anything else forwards the bytes it was given.
  const sendBody =
    request.method !== "GET" && request.method !== "HEAD" && request.body !== undefined;
  const response = sendBody
    ? await fetchImpl(url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
      })
    : await fetchImpl(url, { method: request.method, headers: request.headers });

  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    // set-cookie is preserved as a list below; forEach folds multiples into one
    // comma-joined value a client cannot split back into separate cookies.
    if (key.toLowerCase() !== "set-cookie") headers[key] = value;
  });
  const setCookie = response.headers.getSetCookie();
  if (setCookie.length > 0) headers["set-cookie"] = setCookie;

  return {
    status: response.status,
    headers,
    body: Buffer.from(await response.arrayBuffer()),
  };
};
