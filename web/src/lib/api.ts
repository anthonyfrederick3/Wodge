// A thin wrapper around fetch for the server's JSON API.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: any,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let base = '';
let token: string | null = null;

/** Tests point the client at a server; in the browser the API is same-origin. */
export const setBase = (url: string): void => void (base = url);
export const getBase = (): string => base;
export const setToken = (t: string | null): void => void (token = t);
export const getToken = (): string | null => token;

type Listener = () => void;
const onUnauthorized = new Set<Listener>();
const onSealed = new Set<Listener>();

/** Called when the server stops accepting the current token. */
export const whenUnauthorized = (fn: Listener): void => void onUnauthorized.add(fn);
/** Called when the server reports that it is sealed. */
export const whenSealed = (fn: Listener): void => void onSealed.add(fn);

export interface RequestOptions {
  /** Override the stored token; `null` sends none. */
  token?: string | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

async function failure(res: Response, usedToken: string | null): Promise<ApiError> {
  let code = `http_${res.status}`;
  let message = res.statusText || 'Request failed';
  let detail: unknown;
  try {
    const body = await res.json();
    code = body.error ?? code;
    message = body.message ?? message;
    detail = body.detail;
  } catch {
    // Not JSON: keep the status text.
  }
  if (res.status === 401 && usedToken && usedToken === token) for (const fn of onUnauthorized) fn();
  if (res.status === 503 && code === 'sealed') for (const fn of onSealed) fn();
  return new ApiError(res.status, code, message, detail);
}

async function send(method: string, path: string, body: BodyInit | undefined, opts: RequestOptions, json: boolean) {
  const used = opts.token === undefined ? token : opts.token;
  const headers: Record<string, string> = { ...opts.headers };
  if (used) headers.authorization = `Bearer ${used}`;
  if (json && body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`${base}/v1${path}`, { method, headers, body, signal: opts.signal });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'offline', 'Cannot reach the server.');
  }
  if (!res.ok) throw await failure(res, used);
  return res;
}

export async function api<T = any>(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
  const res = await send(method, path, body === undefined ? undefined : JSON.stringify(body), opts, true);
  return res.json() as Promise<T>;
}

export async function putBytes(path: string, data: Uint8Array, opts: RequestOptions = {}): Promise<any> {
  const res = await send('PUT', path, data as BodyInit, opts, false);
  return res.json();
}

export async function getBytes(path: string, opts: RequestOptions = {}): Promise<Uint8Array> {
  const res = await send('GET', path, undefined, opts, false);
  return new Uint8Array(await res.arrayBuffer());
}

/** A sentence a person can act on, for any error this app can produce. */
export function explain(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case 'offline':
        return 'Cannot reach the server. Check your connection and try again.';
      case 'sealed':
        return 'The server is sealed. An operator has to unseal it before anything can be read.';
      case 'unauthorized':
        return 'You are signed out. Sign in again to continue.';
      case 'rate_limited':
        return 'Too many attempts. Wait a minute and try again.';
      case 'too_large':
        return 'That is larger than the server accepts.';
      case 'username_taken':
        return 'That username is taken. Choose another.';
      case 'not_found':
        return 'That no longer exists.';
      default:
        return e.message;
    }
  }
  if (e instanceof Error) return e.message;
  return String(e);
}
