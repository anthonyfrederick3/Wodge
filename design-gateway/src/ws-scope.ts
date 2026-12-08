import transit from "transit-js";

/**
 * Scoping the collaboration socket, one frame at a time.
 *
 * The WebSocket is the second data plane, and it needs the same treatment the
 * RPC plane gets: a session minted for board A must not read, subscribe to, or
 * announce presence on board B, even when the shared Penpot profile behind it can
 * legitimately reach both. Penpot's own backend patch checks that the profile may
 * READ the file it subscribes to — necessary, but not sufficient here, because one
 * profile is admitted to every board its user opens. Board scope is the gateway's
 * to enforce, and this is where it does it: every client→server frame is classified
 * against the ticket's single file before it is allowed upstream.
 *
 * Frames are transit, the same encoding the RPC bodies use, decoded with the
 * reference reader rather than pattern-matched — a subscribe frame that named its
 * file with a cache back-reference would slip a hand-rolled matcher.
 */

/** What to do with a client frame. */
export type FrameAction =
  | { readonly kind: "forward" }
  /** Drop silently — high-frequency or noise; the client is not told. */
  | { readonly kind: "drop"; readonly reason: string }
  /** Refuse and tell the client — a subscribe to a file outside scope. */
  | { readonly kind: "refuse"; readonly reason: string };

const reader = transit.reader("json");

/** A transit keyword stringifies with a leading colon; normalise it away. */
const keywordName = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  return String(value).replace(/^:/, "");
};

/**
 * Frames the editor legitimately sends that carry no file scope and cannot widen
 * it: connection lifecycle and the client's own keepalive. Forwarded as-is.
 */
const SCOPELESS_FORWARD = new Set(["open", "close", "keepalive", "disconnect"]);

/**
 * Frames whose scope is a client-supplied `:file-id` that MUST equal the ticket's
 * file. `subscribe-file` opens the file's change stream; `pointer-update`
 * announces presence on it; `unsubscribe-file` names a file too. Any of them for
 * another file is refused — the per-frame invariant is that a recognised
 * `:file-id` is never anything but the ticket's root.
 */
const FILE_SCOPED = new Set(["subscribe-file", "pointer-update", "unsubscribe-file"]);

/**
 * Classify one client→server frame against the ticket's single file.
 *
 * Default-deny: a frame we cannot decode, or whose type we do not recognise, is
 * dropped. The set of things the embedded editor sends is small and known; a
 * Penpot upgrade that introduces a new frame fails closed here rather than
 * silently widening the socket.
 */
export const classifyFrame = (frame: string, root: string): FrameAction => {
  let decoded: unknown;
  try {
    decoded = reader.read(frame);
  } catch {
    return { kind: "drop", reason: "frame is not decodable transit" };
  }
  const map = decoded as { get?: (k: unknown) => unknown } | null;
  if (map === null || typeof map?.get !== "function") {
    return { kind: "drop", reason: "frame is not a transit map" };
  }

  const type = keywordName(map.get(transit.keyword("type")));
  if (type === undefined) return { kind: "drop", reason: "frame names no type" };

  if (SCOPELESS_FORWARD.has(type)) return { kind: "forward" };

  if (FILE_SCOPED.has(type)) {
    const fileId = map.get(transit.keyword("file-id"));
    if (fileId === null || fileId === undefined) {
      return { kind: "drop", reason: `${type} names no file` };
    }
    if (String(fileId) !== root) {
      // A subscribe is worth telling the client about — it will wait forever for
      // a stream it will never get otherwise. Presence noise is not.
      return type === "subscribe-file"
        ? { kind: "refuse", reason: "subscription is outside this board" }
        : { kind: "drop", reason: "pointer update is outside this board" };
    }
    return { kind: "forward" };
  }

  // subscribe-team (cross-file by definition; linked libraries are an explicitly
  // unsupported initial feature), broadcast (injects into the profile topic), and
  // anything unrecognised: denied.
  return { kind: "drop", reason: `frame type ${type} is not part of the embedded editor surface` };
};
