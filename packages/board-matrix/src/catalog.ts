import { boardIdFor, scopeOf } from "@chat/contracts/boards/identity";
import type {
  BoardCatalog,
  BoardKind,
  BoardSummary,
  CapabilitySet,
  SetupAction,
} from "@board-kit/contracts";
import type {
  BoardEventContentDTO,
  BoardStateEventDTO,
  BoardThumbnailContentDTO,
  BoardThumbnailEventDTO,
} from "@chat/contracts/dtos/rooms";
import type { PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import {
  boardCapabilitiesFor,
  DEFAULT_BOARD_CAPABILITY_CONFIG,
  type BoardCapabilityConfig,
} from "@chat/contracts/boards/capability";

/**
 * `BoardCatalog` over Matrix room state.
 *
 * Implements the port; it does not extend it. `boardsEnabled` and `enableBoards`
 * are Matrix concepts and deliberately absent from the public surface — the
 * shell learns "can I create here?" from `capabilities()` and gets an opaque
 * `setupAction()` to fix it. Nostr returns `null` there and the shell never
 * learns the difference.
 */

/** Just the slice of `MatrixDataLayer` the catalogue needs. */
export interface BoardCatalogDeps {
  listBoardEvents(roomId: string): Promise<BoardStateEventDTO[]>;
  putBoardEvent(roomId: string, boardId: string, content: BoardEventContentDTO): Promise<void>;
  listBoardThumbnails(roomId: string): Promise<BoardThumbnailEventDTO[]>;
  putBoardThumbnail(
    roomId: string,
    boardId: string,
    content: BoardThumbnailContentDTO,
  ): Promise<void>;
  boardsEnabled(roomId: string): Promise<boolean>;
  enableBoards(roomId: string): Promise<void>;
  /**
   * Whether this user could perform `enableBoards`. Adapter-side because the
   * required level falls back to `state_default`, which `PowerLevelsDTO` omits.
   */
  canEnableBoards(roomId: string): Promise<boolean>;
  getPowerLevels(roomId: string): Promise<PowerLevelsDTO>;
  /**
   * Calls `handler` when this room changes in a way the catalogue could care
   * about, and returns an unsubscribe.
   *
   * The adapter takes a room-level signal rather than a board-level one because
   * that is all Matrix offers: board records are room state, and sync reports
   * that the room's state moved, not which event did.
   */
  watchRoom(roomId: string, handler: () => void): () => void;
  /** Who we are, for `createdBy`. */
  currentUserId(): string;
  /**
   * The deployment's board service account, if one is configured.
   *
   * OPTIONAL as a whole: a deployment with no relay has no account to invite,
   * and the catalogue must not dangle a reprovision affordance over a service
   * that does not exist. When present, enabling boards invites the account
   * (best-effort — see `setupAction`), and `reprovisionAction` offers the same
   * invite for a room where it never landed.
   */
  boardService?: {
    /** The account's user id, e.g. `@jam-sync:agency.gov`. */
    readonly userId: string;
    isMember(roomId: string): Promise<boolean>;
    invite(roomId: string): Promise<void>;
    /**
     * Where a swallowed invite failure is REPORTED. Best-effort must not mean
     * silent: the operator who can fix a missing invite finds out here, not
     * from a deletion sweep that never concludes.
     */
    warn(message: string): void;
  };
}

export interface BoardCatalogOptions {
  readonly now?: () => number;
  /**
   * Board id generator.
   *
   * Injected, and random by default. Deriving an id from a state snapshot —
   * "count the existing boards, take the next number" — races: two clients read
   * the same state, pick the same id, write the same state key, and Matrix keeps
   * only the last. No local collision check can see a concurrent writer.
   */
  readonly newId?: () => string;
  /** Deployment thresholds; shared with `chat-acl-bridge`. */
  readonly capabilities?: BoardCapabilityConfig;
}

/**
 * The scope is encoded in the board id.
 *
 * `rename(boardId, …)` and `archive(boardId)` carry no scope, but a Matrix write
 * needs a room. The alternatives were worse: searching every joined room per
 * call, or holding a mutable id→room index that goes stale the moment another
 * client creates a board. `|` cannot appear in a Matrix room id, so the split is
 * unambiguous.
 */

export { boardIdFor, scopeOf };

class BoardCatalogError extends Error {
  readonly code: "NotFound" | "Forbidden";
  constructor(code: "NotFound" | "Forbidden", message: string) {
    super(message);
    this.name = "BoardCatalogError";
    this.code = code;
  }
}

const toSummary = (
  scopeId: string,
  event: BoardStateEventDTO,
  thumbnailUri?: string,
): BoardSummary => ({
  boardId: event.boardId,
  scopeId,
  kind: event.content.kind,
  lifecycle: event.content.lifecycle,
  title: event.content.title,
  // Merged from the separate thumbnail event, which is the authority; the
  // catalogue entry's own field is legacy and no longer written.
  ...(thumbnailUri === undefined ? {} : { thumbnailUri }),
  createdBy: event.content.createdBy,
  createdAt: event.content.createdAt,
  updatedAt: event.content.updatedAt,
});

export const createBoardCatalog = (
  deps: BoardCatalogDeps,
  options: BoardCatalogOptions = {},
): BoardCatalog => {
  const {
    now = () => Date.now(),
    newId = () => crypto.randomUUID(),
    capabilities: capabilityConfig = DEFAULT_BOARD_CAPABILITY_CONFIG,
  } = options;
  const requireScope = (boardId: string): string => {
    const scopeId = scopeOf(boardId);
    if (scopeId === null) {
      throw new BoardCatalogError("NotFound", `Unknown board: ${boardId}`);
    }
    return scopeId;
  };

  /** The current entry, so rewrites preserve fields they do not touch. */
  const requireEntry = async (boardId: string) => {
    const scopeId = requireScope(boardId);
    const events = await deps.listBoardEvents(scopeId);
    const found = events.find((e) => e.boardId === boardId);
    if (!found) throw new BoardCatalogError("NotFound", `Unknown board: ${boardId}`);
    return { scopeId, content: found.content };
  };

  /**
   * Capabilities follow the user's LEVEL and the deployment config — nothing
   * else. Whether the room has opted in is a separate question, gated
   * separately in `create`.
   *
   * Folding the opt-in in here made every member an editor the moment a room
   * enabled boards, ignoring `editPowerLevel`, and made the shell disagree with
   * the ACL bridge that governs agent access to the same boards.
   */
  const capsFor = async (scopeId: string): Promise<CapabilitySet> => {
    const pl = await deps.getPowerLevels(scopeId);
    return boardCapabilitiesFor(pl.ownLevel, capabilityConfig);
  };

  return {
    /**
     * Active boards by default; archived ones on request.
     *
     * `deleted` is never returned: the lifecycle exists so a record can be
     * tombstoned without destroying room-state history, not so the catalogue can
     * hand it back.
     */
    list: async (
      scopeId: string,
      listOptions?: { readonly includeArchived?: boolean },
    ): Promise<readonly BoardSummary[]> => {
      const includeArchived = listOptions?.includeArchived ?? false;
      const [events, thumbnails] = await Promise.all([
        deps.listBoardEvents(scopeId),
        deps.listBoardThumbnails(scopeId),
      ]);
      const byBoard = new Map(thumbnails.map((t) => [t.boardId, t.content.uri]));
      return events
        .filter(
          (e) =>
            e.content.lifecycle === "active" ||
            (includeArchived && e.content.lifecycle === "archived"),
        )
        .map((e) => toSummary(scopeId, e, byBoard.get(e.boardId)));
    },

    create: async (scopeId: string, kind: BoardKind, title: string): Promise<BoardSummary> => {
      // TWO gates, deliberately distinct. The room opt-in is a hard
      // precondition from the spec — no level bypasses it — and the user's own
      // capability is a separate question. Collapsing them let a moderator
      // create boards in a room that had never opted in.
      if (!(await deps.boardsEnabled(scopeId))) {
        throw new BoardCatalogError("Forbidden", "Boards are not enabled in this room");
      }
      if (!(await capsFor(scopeId)).has("edit")) {
        throw new BoardCatalogError(
          "Forbidden",
          "You do not have permission to create boards here",
        );
      }
      const boardId = boardIdFor(scopeId, newId());

      const stamp = now();
      const content: BoardEventContentDTO = {
        kind,
        title,
        lifecycle: "active",
        createdBy: deps.currentUserId(),
        createdAt: stamp,
        updatedAt: stamp,
      };
      await deps.putBoardEvent(scopeId, boardId, content);
      return toSummary(scopeId, { boardId, content });
    },

    rename: async (boardId: string, title: string): Promise<void> => {
      const { scopeId, content } = await requireEntry(boardId);
      // Full rewrite, preserving everything else. A state event is REPLACED
      // rather than merged, so a partial write would drop the thumbnail.
      await deps.putBoardEvent(scopeId, boardId, {
        ...content,
        title,
        updatedAt: now(),
      });
    },

    archive: async (boardId: string): Promise<void> => {
      const { scopeId, content } = await requireEntry(boardId);
      // Lifecycle change, not a redaction: the history stays.
      await deps.putBoardEvent(scopeId, boardId, {
        ...content,
        lifecycle: "archived",
        updatedAt: now(),
      });
    },

    /**
     * Re-list on any structural change to the room.
     *
     * This is what makes a newly created board appear. `putBoardEvent` resolves
     * when the SERVER has accepted the state event, not when this client's own
     * state reflects it — the event arrives moments later on sync. Without this
     * the list stayed as it was until something remounted it, so a user had to
     * leave the boards tab and come back to see what they had just made.
     */
    subscribe: (scopeId: string, handler: () => void): (() => void) =>
      deps.watchRoom(scopeId, handler),

    capabilities: (scopeId: string): Promise<CapabilitySet> => capsFor(scopeId),

    /**
     * BOTH gates, matching `create` exactly.
     *
     * The shell asks this instead of inferring from `edit`, because the room
     * opt-in is invisible to it — a member with `edit` in a room that has not
     * opted in would otherwise be shown a create control that fails.
     */
    canCreate: async (scopeId: string): Promise<boolean> =>
      (await deps.boardsEnabled(scopeId)) && (await capsFor(scopeId)).has("edit"),

    capabilitiesForBoard: async (boardId: string): Promise<CapabilitySet> => {
      // Resolved through the entry rather than the id alone, so an unknown board
      // rejects instead of silently answering for a scope it is not in.
      const { scopeId } = await requireEntry(boardId);
      return capsFor(scopeId);
    },

    setupAction: async (scopeId: string): Promise<SetupAction | null> => {
      if (await deps.boardsEnabled(scopeId)) return null;
      // Asked of the adapter, not computed here: the level needed to rewrite
      // power levels falls back to `state_default`, which `PowerLevelsDTO`
      // omits. Offering an action the homeserver will reject is worse than
      // offering none.
      if (!(await deps.canEnableBoards(scopeId))) return null;
      return {
        label: "Enable boards",
        run: async () => {
          // The enable is the action; the invite rides along. Ordered this way
          // because the invite is worthless in a room that failed to enable,
          // and an enable is fully useful in a room whose invite failed.
          await deps.enableBoards(scopeId);
          const service = deps.boardService;
          if (service === undefined) return;
          try {
            await service.invite(scopeId);
          } catch (cause) {
            // The invite buys deletion hygiene, not access. Failing the whole
            // enable over it would let an unrelated service outage block people
            // from using boards at all — the cost of a missing invite is
            // bounded and recoverable: the relay lists the room inaccessible,
            // concludes nothing about it, and `reprovisionAction` re-offers the
            // invite. Reported, because best-effort must not mean silent.
            service.warn(
              `Boards were enabled in ${scopeId}, but the board service account ` +
                `${service.userId} could not be invited: ${String(cause)}. ` +
                `Use the re-provision action to invite it later.`,
            );
          }
        },
      };
    },

    /**
     * The invite alone, for a room that is enabled but the service cannot see.
     *
     * Offered exactly while something is missing: boards enabled AND the
     * service not a member. `setupAction` disappears the moment a room becomes
     * enabled, which is precisely when this state can begin — without a second
     * affordance the recovery is documented but unreachable, and that room's
     * deletion sweep is inconclusive forever.
     */
    reprovisionAction: async (scopeId: string): Promise<SetupAction | null> => {
      const service = deps.boardService;
      if (service === undefined) return null;
      if (!(await deps.boardsEnabled(scopeId))) return null;
      if (await service.isMember(scopeId)) return null;
      return {
        label: "Re-invite board service",
        // The invite and nothing else: enabling is already done, and re-running
        // it from here would rewrite power levels an admin may have tuned since.
        run: () => service.invite(scopeId),
      };
    },
  };
};

export { BoardCatalogError };
