import { DataLayerError } from "../errors";
import { isForbiddenError, isNotFoundError, matrixErrcode, matrixHttpStatus } from "./matrix-error";

// SDK error-translation family extracted from WebDataLayer (god-file split):
// maps raw MatrixError-shaped failures to clean DataLayerError codes across the
// room-action, login, and Synapse-admin paths, plus the low-level errcode/message
// readers and the network-error heuristic they share. Pure functions.

/**
 * Map a MatrixError-shaped failure onto a clean DataLayerError code with
 * caller-supplied messages: 404/M_NOT_FOUND → NotFound, 403/M_FORBIDDEN →
 * Forbidden, anything else → a recoverable NetworkError. Keeps the raw SDK
 * string (with its HTTP code + URL) out of the UI.
 */
export function translateRoomActionError(
  err: unknown,
  messages: { notFound: string; forbidden: string; fallback: string },
): DataLayerError {
  if (isNotFoundError(err)) {
    return DataLayerError.of("NotFound", messages.notFound, { context: { cause: String(err) } });
  }
  if (isForbiddenError(err)) {
    return DataLayerError.of("Forbidden", messages.forbidden, { context: { cause: String(err) } });
  }
  return DataLayerError.of("NetworkError", messages.fallback, {
    recoverable: true,
    context: { cause: String(err) },
  });
}

export function translateJoinError(err: unknown, target: string): DataLayerError {
  return translateRoomActionError(err, {
    notFound: `No room found for "${target}"`,
    forbidden: `You don't have permission to join "${target}"`,
    fallback: `Couldn't join "${target}"`,
  });
}

/**
 * Translate a user-action failure into a clean, uniform DataLayerError using the
 * `action` phrase, e.g. "ban this member", "delete this message", "leave this
 * room". Shared by moderation, redaction, edit, reaction, and membership paths
 * so every homeserver rejection surfaces the same way (Forbidden / NetworkError /
 * NotFound) rather than a raw SDK string.
 */
export function translateActionError(err: unknown, action: string): DataLayerError {
  return translateRoomActionError(err, {
    notFound: `Couldn't ${action} — it may no longer exist.`,
    forbidden: `You don't have permission to ${action}.`,
    fallback: `Couldn't ${action}.`,
  });
}

export function isAliasConflictError(err: unknown): boolean {
  return matrixErrcode(err) === "M_ROOM_IN_USE" || matrixHttpStatus(err) === 409;
}

/**
 * matrix-js-sdk's login errors come as `MatrixError`-shaped objects with an
 * `errcode` field (e.g. `M_FORBIDDEN`, `M_USER_DEACTIVATED`,
 * `M_UNKNOWN_TOKEN`). Translate the common cases to typed `AppError` codes.
 *
 * When there's no `errcode` we classify by error shape: a `TypeError`
 * (browser's `fetch` failure mode) or a connection-shaped message becomes
 * `NetworkError` (recoverable). Other unknowns become `ServerError`.
 */
export function translateSdkLoginError(err: unknown): DataLayerError {
  const errcode = readErrcode(err);
  switch (errcode) {
    case "M_FORBIDDEN":
    case "M_USER_DEACTIVATED":
      return DataLayerError.of("NotAuthenticated", "Invalid username or password");
    case "M_LIMIT_EXCEEDED":
      return DataLayerError.of("RateLimited", "Too many sign-in attempts", { recoverable: true });
    case "M_USER_IN_USE":
      return DataLayerError.of("Conflict", "User already signed in elsewhere");
    case null:
      if (looksLikeNetworkError(err)) {
        return DataLayerError.of("NetworkError", "Could not reach the homeserver", {
          recoverable: true,
          context: { cause: String(err) },
        });
      }
      return makeServerError(err, null);
    default:
      return makeServerError(err, errcode);
  }
}

export function readDummyAuthSession(err: unknown): string | null {
  if (matrixHttpStatus(err) !== 401) return null;
  const data = (err as { data?: { session?: unknown; flows?: unknown } }).data;
  if (typeof data?.session !== "string" || !Array.isArray(data.flows)) return null;
  const open = (data.flows as { stages?: unknown }[]).some(
    ({ stages }) => Array.isArray(stages) && stages.every((stage) => stage === "m.login.dummy"),
  );
  return open ? data.session : null;
}

export function translateSdkRegisterError(err: unknown): DataLayerError {
  const errcode = readErrcode(err);
  switch (errcode) {
    case "M_USER_IN_USE":
    case "M_EXCLUSIVE":
      return DataLayerError.of("Conflict", "That username is taken");
    case "M_INVALID_USERNAME":
      return DataLayerError.of("InvalidInput", "That username can't be used. Try another.");
    case "M_WEAK_PASSWORD":
    case "M_PASSWORD_TOO_SHORT":
    case "M_PASSWORD_NO_DIGIT":
    case "M_PASSWORD_NO_UPPERCASE":
    case "M_PASSWORD_NO_LOWERCASE":
    case "M_PASSWORD_NO_SYMBOL":
      return DataLayerError.of("InvalidInput", "Choose a stronger password.");
    case "M_LIMIT_EXCEEDED":
      return DataLayerError.of("RateLimited", "Too many sign-up attempts", { recoverable: true });
    default:
      if (matrixHttpStatus(err) === 401 || isForbiddenError(err)) {
        return DataLayerError.of("Forbidden", "This server doesn't allow sign-ups");
      }
      if (errcode === null && looksLikeNetworkError(err)) {
        return DataLayerError.of("NetworkError", "Could not reach the homeserver", {
          recoverable: true,
          context: { cause: String(err) },
        });
      }
      return makeServerError(err, errcode);
  }
}

/**
 * Heuristic for "this error is from the network layer, not the server."
 *
 * - The browser's `fetch` throws a `TypeError` on connection failure.
 * - Node's undici throws `ConnectError`/`Headers timeout`-shaped errors.
 * - Other runtimes vary, but the message strings are stable enough to
 *   match the common patterns.
 *
 * False positives are bounded by the call site: we only consult this when
 * the error has no `errcode`, so a real server response with a recognizable
 * code is never misclassified.
 */
export function looksLikeNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (typeof err === "object" && err !== null && "name" in err) {
    const name = (err as { name?: unknown }).name;
    if (typeof name === "string" && /connect|network|abort/i.test(name)) return true;
  }
  const message = readMessage(err)?.toLowerCase() ?? "";
  return (
    message.includes("failed to fetch") ||
    message.includes("network") ||
    message.includes("connection") ||
    message.includes("econnrefused") ||
    message.includes("etimedout") ||
    message.includes("getaddrinfo")
  );
}

export function makeServerError(err: unknown, errcode: string | null): DataLayerError {
  const options: { recoverable?: boolean; context?: Record<string, unknown> } = {
    recoverable: true,
  };
  if (errcode) options.context = { errcode };
  return DataLayerError.of("ServerError", readMessage(err) ?? "Sign-in failed", options);
}

/**
 * Classify a Synapse Admin API failure: 403 means the HOMESERVER refused the
 * account (not a server admin) — the authorization always lives there, never
 * in the client. Everything else is transport-classified as usual.
 */
export function translateAdminError(err: unknown, label: string): DataLayerError {
  if (isForbiddenError(err)) {
    return DataLayerError.of("Forbidden", `You need server-admin access to ${label}`);
  }
  if (isNotFoundError(err)) {
    return DataLayerError.of("NotFound", `Couldn’t ${label}: unknown account`);
  }
  return looksLikeNetworkError(err)
    ? DataLayerError.of("NetworkError", `Couldn’t reach the homeserver to ${label}`, {
        recoverable: true,
        context: { cause: String(err) },
      })
    : DataLayerError.of("ServerError", `Couldn’t ${label}`, { context: { cause: String(err) } });
}

/**
 * The user-interactive-auth session id from a 401 UIA challenge, or undefined
 * when the failure isn't one. matrix-js-sdk surfaces the 401 body (session /
 * flows / params) on `MatrixError.data`.
 */
export function readUiaSession(err: unknown): string | undefined {
  if (matrixHttpStatus(err) !== 401) return undefined;
  const data = (err as { data?: { session?: unknown } } | null | undefined)?.data;
  const session = data?.session;
  return typeof session === "string" ? session : undefined;
}

/**
 * Classify a delete-device failure: a rejected password (M_FORBIDDEN, or a 401
 * re-challenge after we supplied credentials) is a user-correctable InvalidInput;
 * everything else is transport-classified like the other encryption flows.
 */
export function classifySignOutDeviceError(err: unknown): DataLayerError {
  if (readErrcode(err) === "M_FORBIDDEN" || matrixHttpStatus(err) === 401) {
    return DataLayerError.of("InvalidInput", "That password was incorrect");
  }
  return looksLikeNetworkError(err)
    ? DataLayerError.of("NetworkError", "Couldn’t reach the homeserver to sign out the device", {
        recoverable: true,
        context: { cause: String(err) },
      })
    : DataLayerError.of("ServerError", "Couldn’t sign out that device", {
        context: { cause: String(err) },
      });
}

/** `matrixErrcode` with this module's `null` convention (vs its `undefined`). One
 * reader underneath — don't reintroduce a second errcode-extraction path. */
export function readErrcode(err: unknown): string | null {
  const code = matrixErrcode(err);
  return typeof code === "string" ? code : null;
}

export function readMessage(err: unknown): string | null {
  if (typeof err === "object" && err !== null && "message" in err) {
    const v = (err as { message?: unknown }).message;
    return typeof v === "string" ? v : null;
  }
  return null;
}
