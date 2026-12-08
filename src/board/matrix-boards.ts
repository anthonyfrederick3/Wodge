import type { ThumbnailSink } from "@board-kit/boards";
import type { BoardCatalog, CommentStore } from "@board-kit/contracts";
import {
  createBoardCatalog,
  createMatrixCommentStore,
  type BoardCatalogDeps,
} from "@chat/board-matrix";
import {
  DEFAULT_BOARD_CAPABILITY_CONFIG,
  type BoardCapabilityConfig,
} from "@chat/contracts/boards/capability";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { invalidatesRoomState } from "@chat/contracts/events";

/**
 * Everything Matrix-specific that the board shell needs, and nothing more.
 *
 * board-kit never learns what a room, a power level or an `mxc://` uri is. This
 * module is the whole of that translation, so the seam is one file rather than
 * scattered through components.
 */

export interface MatrixBoardBindings {
  readonly catalog: BoardCatalog;
  /**
   * Comments for one room's boards.
   *
   * Per room because a Matrix event id does not name the room it lives in, so
   * `CommentStore.reply(commentId, …)` could not resolve one — see
   * `createMatrixCommentStore`.
   */
  readonly comments: (roomId: string) => CommentStore;
  readonly thumbnails: ThumbnailSink;
  /**
   * Uploads a rendered thumbnail and resolves to its `mxc://` uri.
   *
   * Property, not method shorthand: it is passed to board-kit detached from
   * this object, so declaring it as a method would claim a `this` it never uses.
   *
   * There is deliberately no `resolveThumbnailUri` here. Resolving Matrix media
   * requires an authenticated fetch, so it cannot be synchronous — see
   * `MatrixBoardThumbnail`.
   */
  readonly upload: (blob: Blob) => Promise<string>;
  /**
   * The DESIGN service account's room membership, surfaced for the design-board
   * creation flow. Present only when `designServiceUserId` is configured.
   *
   * Mirrors the enable-boards `boardService` (see `BoardCatalogDeps`), but is
   * driven at board CREATION time by `ActivitiesPanel` rather than through the
   * catalogue: the design gateway grades a design board by reading its room's
   * state as this account, so it must already be a member before the FIRST
   * design board can be graded. `isMember` doubles as the "first design board"
   * gate — a prior design board already invited it, so a present account means
   * nothing to do — and as the already-in-room tolerance. Best-effort orchestration
   * (check, then invite) and the degraded-state surface both live in the panel,
   * which is why this exposes the primitives rather than a swallow-and-warn.
   */
  readonly designService?: {
    /** The account's user id, e.g. `@design-sync:agency.gov`. */
    readonly userId: string;
    isMember(roomId: string): Promise<boolean>;
    invite(roomId: string): Promise<void>;
  };
}

/** The slice of the data layer these bindings need. */
export interface BoardsHost {
  readonly layer: MatrixDataLayer;
  /** The signed-in user, for `createdBy`. */
  readonly userId: string;
  readonly uploadMedia: (blob: Blob) => Promise<string>;
  /**
   * Deployment thresholds. Omitted, boards are collaborative — `edit` from PL 0.
   * A read-mostly deployment raises `editPowerLevel` here, in one place, and
   * `chat-acl-bridge` must be configured to match (see its README).
   */
  readonly capabilityConfig?: BoardCapabilityConfig;
  /**
   * The deployment's board sync service account, e.g. `@jam-sync:agency.gov`.
   *
   * Omitted, no invite rides along with enabling boards and no reprovision
   * affordance ever appears — a deployment with no relay has no account to
   * invite. The id must match the credential the relay itself holds; the
   * jam-sync README records the deployment order.
   */
  readonly boardServiceUserId?: string;
  /**
   * The deployment's DESIGN service account, e.g. `@design-sync:agency.gov`.
   *
   * A SEPARATE principal from {@link boardServiceUserId} (independent revocation
   * + audit): the design gateway grades a design board by reading its room's
   * state as this account, so it must be a member of any room that has a design
   * board — otherwise the gateway can't grade and the board's mint 503s. Omitted,
   * no design tier is deployed and creating a design board invites no one. The id
   * must match the account the design gateway authenticates as.
   */
  readonly designServiceUserId?: string;
  /** Where a swallowed best-effort failure is reported. Defaults to console. */
  readonly warn?: (message: string) => void;
}

export const createMatrixBoardBindings = ({
  layer,
  userId,
  uploadMedia,
  capabilityConfig,
  boardServiceUserId,
  designServiceUserId,
  warn,
}: BoardsHost): MatrixBoardBindings => {
  const editLevel =
    capabilityConfig?.editPowerLevel ?? DEFAULT_BOARD_CAPABILITY_CONFIG.editPowerLevel;
  // Threaded beside the edit level: provisioning writes the ceremony session
  // entry at the MANAGER threshold, so the room refuses exactly what the UI's
  // canManage refuses — a divergence here would let a member below the
  // configured bar run a retro from another Matrix client.
  const managerLevel =
    capabilityConfig?.managerPowerLevel ?? DEFAULT_BOARD_CAPABILITY_CONFIG.managerPowerLevel;
  // Registry semantics: a board tier is enabled iff its service is wired. A disabled
  // tier's boards must leave no trace — filtering the ONE catalogue read below makes
  // them vanish everywhere, because rename/archive/capabilitiesForBoard all resolve
  // the entry through it and so answer NotFound for a board of a disabled kind.
  const boardsEnabled = boardServiceUserId !== undefined;
  const designEnabled = designServiceUserId !== undefined;
  const deps: BoardCatalogDeps = {
    // Purpose-tagged boards are invisible to the CATALOGUE, filtered at its
    // one read path so every consumer inherits the rule: listings skip them,
    // and rename/archive/capabilitiesForBoard — which all resolve the entry
    // through this same read — answer NotFound, so no tile action can touch a
    // session-owned canvas. The Activities surface derives its view from
    // SESSIONS and the retro flows read the layer directly, which is how the
    // object appears exactly once (room-activities design §3.1). A board whose
    // KIND belongs to a disabled tier is filtered here for the same reason.
    listBoardEvents: async (roomId) =>
      (await layer.listBoardEvents(roomId)).filter((e) => {
        if (e.content.purpose !== undefined) return false;
        return e.content.kind === "design" ? designEnabled : boardsEnabled;
      }),
    listBoardThumbnails: (roomId) => layer.listBoardThumbnails(roomId),
    putBoardThumbnail: (roomId, boardId, content) =>
      layer.putBoardThumbnail(roomId, boardId, content),
    putBoardEvent: (roomId, boardId, content) => layer.putBoardEvent(roomId, boardId, content),
    // The deployment's edit threshold reaches the ROOM, not just the UI.
    // Matrix enforces power levels, so a read-mostly deployment that only
    // withheld `edit` in its own components would still let another Matrix
    // client write board state.
    boardsEnabled: (roomId) => layer.boardsEnabled(roomId, editLevel, managerLevel),
    enableBoards: (roomId) => layer.enableBoards(roomId, editLevel, managerLevel),
    canEnableBoards: (roomId) => layer.canEnableBoards(roomId, editLevel, managerLevel),
    getPowerLevels: (roomId) => layer.getPowerLevels(roomId),
    // Narrow changes are skipped: a busy room would otherwise re-list the
    // catalogue on every message, and a board COMMENT changes no catalogue
    // entry. Everything broad — a board written, a permission changed — is a
    // reason to look again.
    watchRoom: (roomId, handler) =>
      layer.subscribe("room.updated", (event) => {
        if (event.roomId !== roomId) return;
        if (!invalidatesRoomState(event.changed)) return;
        handler();
      }),
    currentUserId: () => userId,
    ...(boardServiceUserId === undefined
      ? {}
      : {
          boardService: {
            userId: boardServiceUserId,
            // Membership is asked of the SERVER (see WebDataLayer.getMembership):
            // an invited-but-not-joined service still needs no second invite, so
            // anything but "no membership at all" counts as present. "leave" and
            // "ban" mean someone REMOVED it — re-inviting over a ban would fail,
            // and over a leave deserves an explicit decision, so both offer the
            // action again.
            isMember: async (roomId: string) => {
              const membership = await layer.getMembership(roomId, boardServiceUserId);
              return membership === "join" || membership === "invite";
            },
            invite: (roomId: string) => layer.inviteUser(roomId, boardServiceUserId),
            warn:
              warn ??
              ((message: string) => {
                console.warn(message);
              }),
          },
        }),
  };

  // The DESIGN service account's room membership, exposed for the design-board
  // creation flow. Unlike boardService — which rides enable-boards from inside
  // the catalogue — this is driven at CREATION time by ActivitiesPanel, because
  // the gateway must already be a member before the first design board can be
  // graded. Same isMember rule and rationale as boardService above: an
  // invited-but-not-joined account needs no second invite, so anything but "no
  // membership at all" counts as present, and "leave"/"ban" read as absent so a
  // removed account is offered the invite again.
  const designService =
    designServiceUserId === undefined
      ? undefined
      : {
          userId: designServiceUserId,
          isMember: async (roomId: string): Promise<boolean> => {
            const membership = await layer.getMembership(roomId, designServiceUserId);
            return membership === "join" || membership === "invite";
          },
          invite: (roomId: string): Promise<void> => layer.inviteUser(roomId, designServiceUserId),
        };

  return {
    comments: (roomId) =>
      createMatrixCommentStore(
        {
          // Straight through. Whether the answer reaches the start of the
          // room's history is the DATA LAYER's to state — it is the only side
          // that knows whether it walked there — and the store turns that into
          // the page's reach.
          listBoardComments: (id) => layer.listBoardComments(id),
          loadOlderComments: (id) => layer.loadOlderBoardComments(id),
          sendBoardComment: (id, content) => layer.sendBoardComment(id, content),
          // ONLY comment signals. Watching all room traffic would re-read the
          // timeline once per message — and on the desktop build that read is a
          // network request.
          watchRoom: (id, handler) =>
            layer.subscribe("room.updated", (event) => {
              if (event.roomId !== id) return;
              if (event.changed !== "comments") return;
              handler();
            }),
        },
        roomId,
      ),

    catalog: createBoardCatalog(
      deps,
      capabilityConfig === undefined ? {} : { capabilities: capabilityConfig },
    ),

    thumbnails: {
      /**
       * Writes ONLY the thumbnail event.
       *
       * The previous version read-modify-wrote the catalogue entry, which
       * Matrix replaces wholesale with no compare-and-swap — so a capture
       * landing after another client renamed or archived the board restored
       * whatever it had read. A separate event can only ever lose to another
       * thumbnail write.
       */
      setThumbnail: (boardId, uri) =>
        layer.putBoardThumbnail(scopeOfBoard(boardId), boardId, {
          uri,
          updatedAt: Date.now(),
        }),
    },

    upload: uploadMedia,

    // Only when a design tier is deployed: with no id there is no account to
    // invite, and the creation flow must not dangle an affordance over a service
    // that does not exist.
    ...(designService === undefined ? {} : { designService }),
  };
};

/**
 * Board ids encode their room, so a thumbnail write can find the entry to
 * rewrite without the caller threading a scope through the pipeline.
 * Mirrors `scopeOf` in `@chat/board-matrix`.
 */
const scopeOfBoard = (boardId: string): string => {
  const at = boardId.lastIndexOf("|");
  if (at <= 0) throw new Error(`Malformed board id: ${boardId}`);
  return boardId.slice(0, at);
};
