import type { CapabilitySet, Participant } from "@board-kit/contracts";

/**
 * The jam document, as the engine sees it.
 *
 * A port, not an implementation. The engine's job is to project a document onto
 * the `BoardEngine` contract and to render it; WHERE the document lives is
 * somebody else's problem — an in-memory double here, a `jam-sync` socket from
 * Task 9. Naming that boundary now is what lets conformance run with no service.
 *
 * Everything asynchronous is modelled as a subscription rather than a poll,
 * because the engine has to emit an event when the document changes and cannot
 * know when to look.
 */

/**
 * One Excalidraw element: the fields the engine reads, and everything else intact.
 *
 * PASSTHROUGH, not a reduction. The engine names the handful of fields it reasons
 * about — geometry to anchor comments, text to index, versions to reconcile — but a
 * document that carried only those would commit a scene stripped of every stroke
 * colour, font, point list and seed the user drew with. What is not named here is
 * still carried, untouched, because it is the document.
 *
 * Deliberately NOT Excalidraw's own type. The scene arrives over a socket written by
 * other clients, so every field is untrusted, and importing a library type would
 * assert a shape nobody validated. The index signature is the honest expression of
 * that: named fields are checked, the rest is opaque cargo.
 */
export interface JamElement {
  readonly id: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Present on Excalidraw's arrow and line elements: what the connector joins. */
  readonly startBinding?: { readonly elementId: string } | null;
  readonly endBinding?: { readonly elementId: string } | null;
  /**
   * Excalidraw's tombstone. It deletes by FLAGGING rather than removing.
   *
   * Carried in the document rather than stripped on the way in, because a delete
   * only propagates as a flag: a client that dropped them would send back a scene
   * with the element simply absent, and a peer that still holds it would treat that
   * as no change at all — resurrecting what someone deleted. The INDEX is where they
   * are excluded, since that is what search and anchoring read.
   */
  readonly isDeleted?: boolean;
  /** A text element's content. */
  readonly text?: string;
  /** For a text element, the shape or arrow it captions. */
  readonly containerId?: string | null;
  /** The frame an element sits inside, if any. */
  readonly frameId?: string | null;
  /** A frame's own name — the only element type that carries one. */
  readonly name?: string | null;
  /** An edge caption, as other clients and older scenes write it. */
  readonly label?: string | null;
  /**
   * Excalidraw's own reconciliation fields.
   *
   * `version` counts changes to an element; `versionNonce` breaks ties between two
   * clients that changed it the same number of times. Together they decide which of
   * two copies of an element survives — see `reconcile.ts`.
   */
  readonly version?: number;
  readonly versionNonce?: number;
  /**
   * A fractional index, which is what Excalidraw orders the scene by.
   *
   * `null` for an element not yet placed in a scene. Ordering by THIS rather than by
   * array position is what lets two clients converge on the same stacking without
   * either of them restacking the board.
   */
  readonly index?: string | null;
  /** Everything else the element carries, preserved without being understood. */
  readonly [field: string]: unknown;
}

export interface JamDocument {
  /**
   * Resolves when the document actually HOLDS a scene — for a live document,
   * the relay's snapshot. Optional: the in-memory double is ready at birth.
   *
   * The engine awaits this before mounting the canvas, because the alternative
   * was observed in the first real wiring: a session whose mint 404s rejects
   * `ready`, but nothing awaited it, so the engine mounted an empty canvas over
   * a connection that never existed — a dead toolbar over nothing, with the
   * failure visible only in the console.
   */
  readonly ready?: Promise<void>;
  /** The current scene. Synchronous: the engine renders from it during mount. */
  elements(): readonly JamElement[];
  /**
   * Publish a local edit, resolving once the document has ACCEPTED it.
   *
   * The resolution is the `saved` boundary the shell shows. A `commit` that
   * resolved on send would report saved for an edit still in flight, and a
   * disconnect would lose work the user was told was safe.
   */
  commit(elements: readonly JamElement[]): Promise<void>;
  /** Remote changes. Called with the whole scene, not a delta. */
  onElements(listener: (elements: readonly JamElement[]) => void): () => void;
  participants(): readonly Participant[];
  onParticipants(listener: (participants: readonly Participant[]) => void): () => void;
  /**
   * What whatever holds the document says the user may do — if it grades at all.
   *
   * OPTIONAL, mirroring the `capabilities` event's own rule: a document with no
   * external authority has nothing to report, and inventing a grant would make
   * the engine claim an authority it does not have.
   *
   * An EVENT with no snapshot to ask for, which makes subscription timing part of
   * the contract — and the contract differs by readiness. A document WITHOUT
   * `ready` is synchronous end to end: its consumer subscribes in the same task
   * that connected, so nothing can emit in between. A document WITH `ready` must
   * REPLAY its most recent report to any subscriber that arrives later, because
   * its consumer necessarily awaits `ready` before subscribing, and a
   * non-replaying implementation would lose every grant announced during the
   * connection — leaving the engine editing under the host's grant alone, which
   * is the arrangement this event exists to narrow. `createLiveDocument` is the
   * reference: it seeds and replays the held grant.
   */
  onCapabilities?(listener: (capabilities: CapabilitySet) => void): () => void;
  /** Store the current scene and name it. The id is opaque to the engine. */
  snapshot(): Promise<string>;
  close(): void;
}
