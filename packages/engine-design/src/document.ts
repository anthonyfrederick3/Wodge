import type { CapabilitySet, Participant, Unsubscribe } from "@board-kit/contracts";

/**
 * The design document, as the engine sees it.
 *
 * A port, not an implementation. The engine projects a document onto the
 * `BoardEngine` contract and drives the editor over it; WHERE the document lives
 * is somebody else's problem — an in-memory double here, the design service and
 * the editor's own derived refs once those exist. Naming the boundary now is what
 * lets this engine be verified with no Penpot running.
 *
 * ONE port for what will be two sources, deliberately. The document facts
 * (objects, roster, the service's own grant) come from the design service; the
 * interaction reports (selection, comment requests, local edits) come from the
 * editor's derived refs, which the embed bundle does not expose yet — its export
 * map is `mount`/`unmount` and nothing else. Splitting them now would name a
 * second boundary before either side of it exists; the split can be made when the
 * ref bridge lands, and the engine will not notice.
 */

/** Where a board's content actually lives, resolved by the service, not the shell. */
export interface DesignTarget {
  readonly fileId: string;
  readonly pageId: string;
  /**
   * The Penpot team the file belongs to. The embed calls `initialize-team` with
   * it on mount, so it is required, not optional — a nil team renders the editor
   * blank. Server-derived (the design service resolves board → file/page/team);
   * the client never supplies it.
   */
  readonly teamId: string;
}

/** Penpot's own bounding box for a shape. */
export interface DesignSelrect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * A prototype link: the only relationship a Penpot page holds.
 *
 * Penpot has no connector shape — a design file's structure is containment plus
 * these. They are what makes a design board's index a graph rather than a list,
 * so they are projected into `connector` nodes and are the reason an agent can
 * read back the flow it was shown.
 */
export interface DesignInteraction {
  /** `navigate`, `open-overlay`, … Penpot's own action names. */
  readonly actionType?: string | null;
  /** The frame this link points at. */
  readonly destination?: string | null;
  readonly [field: string]: unknown;
}

/**
 * One Penpot shape: the fields the engine reads, and everything else intact.
 *
 * PASSTHROUGH, not a reduction — the same rule `engine-jam` applies to an
 * Excalidraw element. The engine names the handful of fields it reasons about
 * (geometry to anchor comments, text to index, links to build the graph) and
 * carries the rest untouched, because the rest is the document: a commit that
 * dropped fills, typography, paths and component references would save a page
 * stripped of the work.
 *
 * Deliberately NOT a type imported from Penpot. These values cross a
 * ClojureScript boundary and arrive as plain JavaScript written by another
 * process, so every field is a claim; importing a library type would assert a
 * shape nobody validated.
 */
export interface DesignObject {
  readonly id: string;
  /** `frame`, `group`, `text`, `rect`, `circle`, `path`, `image`, `bool`, … */
  readonly type: string;
  readonly name?: string | null;
  /** Penpot's own box. Preferred over the loose x/y/width/height below. */
  readonly selrect?: DesignSelrect | null;
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  /** The shape's container — a frame, a group, or the page root. */
  readonly parentId?: string | null;
  readonly frameId?: string | null;
  /** A text shape's content tree: `root` → `paragraph-set` → `paragraph` → leaves. */
  readonly content?: unknown;
  readonly interactions?: readonly DesignInteraction[] | null;
  /** Everything else the shape carries, preserved without being understood. */
  readonly [field: string]: unknown;
}

export interface DesignDocument {
  /**
   * The file and page the editor should open. Read once, at mount: a board does
   * not change which document it is while somebody is looking at it.
   */
  readonly target: DesignTarget;
  /**
   * Resolves once `target` is safe to read. OPTIONAL: an in-memory document knows
   * its target synchronously and omits this. A Penpot-backed one resolves the
   * file/page/team from the design service over the network, so the engine awaits
   * this (alongside the bundle download) before it reads `target` and mounts.
   */
  whenReady?(): Promise<void>;
  /** The page's shapes. Synchronous: the engine publishes an index during mount. */
  objects(): readonly DesignObject[];
  /**
   * Publish a local edit, resolving once the document has ACCEPTED it.
   *
   * The resolution is the `saved` boundary the shell shows. A commit that
   * resolved on send would report saved for an edit still in flight, and a
   * disconnect would lose work the user was told was safe.
   */
  commit(objects: readonly DesignObject[]): Promise<void>;
  /** Changes from elsewhere. Called with the whole page, not a delta. */
  onObjects(listener: (objects: readonly DesignObject[]) => void): Unsubscribe;
  /**
   * A change made HERE, by the user, in the mounted editor.
   *
   * Separate from `onObjects` because only a local edit is the engine's to
   * commit and to report as `dirty`: echoing a peer's change back as an unsaved
   * local one would leave every viewer of a busy board permanently dirty and
   * committing each other's work in a loop.
   */
  onLocalChange(listener: (objects: readonly DesignObject[]) => void): Unsubscribe;
  /** The editor's selection. Ungated — selection reveals nothing a viewer cannot see. */
  onSelection(listener: (nodeIds: readonly string[]) => void): Unsubscribe;
  /** The user asked to comment on a shape. */
  onCommentRequest(listener: (nodeId: string) => void): Unsubscribe;
  /**
   * Put the editor into (or out of) read-only.
   *
   * On the DOCUMENT rather than the bundle because the embed contract has no
   * slot for it: `mount` takes a board, a file and a page. Penpot grades edits
   * through its own `read-only?` context, which the session that owns the
   * editor's state can set; when the embed build grows a capability option this
   * moves there and the engine changes one line.
   *
   * The engine does NOT trust it. Like `engine-jam` with a hidden toolbar, it
   * re-checks the grant before committing anything: a read-only editor is a
   * courtesy to the user, not an authorisation mechanism.
   */
  setEditable(canEdit: boolean): void;
  participants(): readonly Participant[];
  onParticipants(listener: (participants: readonly Participant[]) => void): Unsubscribe;
  /**
   * What the design service says the user may do — if it grades at all.
   *
   * OPTIONAL, mirroring the `capabilities` event's own rule: a document with no
   * external authority has nothing to report, and inventing a grant would make
   * the engine claim an authority it does not have. A Penpot-backed document has
   * one, which is why the conformance double supplies it.
   */
  onCapabilities?(listener: (capabilities: CapabilitySet) => void): Unsubscribe;
  /** Store the current page and name it. The id is opaque to the engine. */
  snapshot(): Promise<string>;
  close(): void;
}
