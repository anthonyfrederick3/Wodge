import type { Capability, CapabilitySet } from "@board-kit/contracts";
import type { JamDocument } from "./document.ts";
import type { JamSession } from "./session.ts";

/**
 * `JamDocument` over a live `JamSession` — the socket behind the port.
 *
 * The engine consumes the port and never learns there is a transport; the
 * session speaks the wire and never learns there is an engine. What this
 * adapter owns is the meaning IN BETWEEN:
 *
 * - `commit` resolves on the relay's ACK, because that is the `saved` boundary
 *   the shell shows. Resolving on send would report saved for an edit still in
 *   flight, and a disconnect would lose work the user was told was safe. A
 *   reject — the relay's or a reconnect's discard — REJECTS the commit, so the
 *   board stays honestly dirty.
 * - the grant is HELD and replayed, because the port carries capabilities as an
 *   event with no snapshot getter, while the session announces its first grant
 *   with the snapshot — usually before anything mounts. Without the replay,
 *   the one report that matters most falls between mount steps and the engine
 *   edits under the host's grant alone.
 */

const CONTRACT_CAPABILITIES: readonly Capability[] = [
  "view",
  "comment",
  "edit",
  "export",
  "inspect",
];

/**
 * `ReadonlySet<string>` → `CapabilitySet`, by filtering rather than asserting.
 *
 * The session's grant is wire strings from an untrusted peer; the contract
 * promises a set of NAMED capabilities. A cast would smuggle whatever the relay
 * said into every consumer's exhaustiveness reasoning.
 */
const decodeGrant = (wire: ReadonlySet<string>): CapabilitySet =>
  new Set(CONTRACT_CAPABILITIES.filter((capability) => wire.has(capability)));

export const createLiveDocument = (session: JamSession): JamDocument => {
  /** Commits awaiting the relay's answer, keyed by the update that carries them. */
  const inFlight = new Map<string, { resolve: () => void; reject: (cause: Error) => void }>();
  /**
   * The grant in force, for subscribers that arrive after it was announced.
   *
   * SEEDED from the session's getter, not just accumulated from its event: the
   * ordinary flow — create the session, await `ready`, then build this adapter
   * — has already consumed the snapshot, and the snapshot is where the first
   * grant was announced.
   */
  const announced = session.grant();
  let grant: CapabilitySet | null = announced === null ? null : decodeGrant(announced);
  const grantListeners = new Set<(capabilities: CapabilitySet) => void>();

  // Subscribed NOW, synchronously with construction — not when the engine gets
  // around to `onCapabilities`. The port documents that subscription timing is
  // part of the contract; holding the subscription here is what turns that
  // burden into a replay instead of a race.
  session.onGrant((capabilities) => {
    grant = decodeGrant(capabilities);
    for (const listener of grantListeners) listener(grant);
  });
  session.onAck((updateId) => {
    inFlight.get(updateId)?.resolve();
    inFlight.delete(updateId);
  });
  session.onReject(({ updateId, reason }) => {
    inFlight.get(updateId)?.reject(new Error(reason));
    inFlight.delete(updateId);
  });
  session.onStatus((status) => {
    if (status !== "closed") return;
    // Closed by the owner or by giving up — either way no socket will ever
    // answer these. Left pending, the engine waits forever and the shell shows
    // dirty with no way out.
    for (const waiting of inFlight.values()) {
      waiting.reject(new Error("The session closed before the edit was acknowledged"));
    }
    inFlight.clear();
  });

  return {
    ready: session.ready,
    elements: () => session.scene(),
    commit: (elements) => {
      const updateId = session.applyLocal(elements);
      // The session refused it — a grader said no, or the session is closed.
      // An immediate rejection, not a hang: nothing holds this edit, and
      // nothing is going to.
      if (updateId === null) return Promise.reject(new Error("The session refused the edit"));
      return new Promise((resolve, reject) => {
        inFlight.set(updateId, { resolve, reject });
      });
    },
    onElements: (listener) => session.onRemote(listener),
    participants: () => session.participants(),
    onParticipants: (listener) => session.onRoster(listener),
    onCapabilities: (listener) => {
      grantListeners.add(listener);
      // The replay: a grant announced before this subscriber existed is still
      // the grant in force, and this port has no getter to ask for it.
      if (grant !== null) listener(grant);
      return () => grantListeners.delete(listener);
    },
    // Straight through: the relay is the only party that can promise storage,
    // and its answer is already the durable id the port wants.
    snapshot: () => session.takeSnapshot(),
    close: () => {
      session.close();
    },
  };
};
