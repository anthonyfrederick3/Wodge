import { useCallback, useEffect, useState } from "react";
import { BoardHost } from "@board-kit/boards";
import { Button } from "../components/primitives/Button";
import { useRoom } from "../hooks/rooms/useRoom";
import type {
  BoardCatalog,
  BoardSummary,
  CapabilitySet,
  CommentStore,
  SurfaceProfile,
} from "@board-kit/contracts";
import type { SnapshotPipeline } from "@board-kit/boards";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { invalidatesRoomState } from "@chat/contracts/events";

/**
 * One opened board, and the state that describes only that opening.
 *
 * **Closing UNMOUNTS this component** — `ActivitiesPanel` renders the hub
 * instead — and that is what makes a reopened board safe. Grant state held
 * above, tagged by board id, survives a close: reopen the same board after a
 * demotion and the retained grant matches, so `BoardHost` mounts with the old
 * `edit` before the fresh read has even started.
 *
 * There is no per-opening key. The guarantee comes from the unmount, so grant
 * state must stay INSIDE this component; hoisting it into the panel reinstates
 * the bug regardless of how the element is keyed.
 *
 * There is deliberately NO retro affordance here (room-activities design
 * §2.5): a retro is a session of the ROOM, reached through the Activities
 * hub, not a mode of whatever board happens to be open. The old header
 * control that bound a ceremony to the open board is gone with the design
 * that allowed it.
 */

/** Nothing, until the host says otherwise. */
const NO_CAPABILITIES: CapabilitySet = new Set();

export interface OpenBoardProps {
  readonly board: BoardSummary;
  readonly roomId: string;
  readonly catalog: BoardCatalog;
  readonly layer: MatrixDataLayer;
  readonly pipeline: SnapshotPipeline;
  readonly engine: Parameters<typeof BoardHost>[0]["engine"];
  /** Where this room's board comments live. */
  readonly comments: CommentStore;
  readonly profile: SurfaceProfile;
  readonly onClose: () => void;
}

export function OpenBoard({
  board,
  roomId,
  catalog,
  layer,
  pipeline,
  engine,
  comments,
  profile,
  onClose,
}: OpenBoardProps): React.JSX.Element {
  // Starts empty: an opening begins with no authority until the host grants it.
  const [capabilities, setCapabilities] = useState<CapabilitySet>(NO_CAPABILITIES);
  // Only for the classification banner: comments are ordinary messages in this
  // room and inherit its encryption, while the board document does not.
  const room = useRoom(roomId);

  useEffect(() => {
    const controller = new AbortController();
    // Only the LATEST read may apply. Two overlap whenever a permission change
    // lands while one is in flight, and a slow PRE-demotion read resolving last
    // would restore the very grant that was revoked.
    let issued = 0;
    const read = () => {
      issued += 1;
      const mine = issued;
      void catalog
        .capabilitiesForBoard(board.boardId)
        .then((next) => {
          if (controller.signal.aborted || mine !== issued) return;
          setCapabilities(next);
        })
        .catch(() => {
          // An unreadable grant is not an open one.
          if (controller.signal.aborted || mine !== issued) return;
          setCapabilities(NO_CAPABILITIES);
        });
    };
    read();

    const off = layer.subscribe("room.updated", (event) => {
      if (event.roomId !== roomId) return;
      // Messages, unread counts, board comments. Re-reading on these would push
      // `setCapabilities` at the live engine continuously in a busy room, and
      // none of them can change what this viewer may do.
      if (!invalidatesRoomState(event.changed)) return;
      if (event.changed === "permissions") {
        // FAIL CLOSED. A demotion is exactly the case where holding the old
        // grant until a slow read returns leaves editing live in the meantime.
        setCapabilities(NO_CAPABILITIES);
      }
      // Other structural changes — a topic edit, someone joining — refresh
      // without blanking the toolbar mid-edit.
      read();
    });
    return () => {
      controller.abort();
      off();
    };
  }, [catalog, layer, board.boardId, roomId]);

  /**
   * A design board takes over the whole window; every other board stays in the
   * pane. This is a deliberate presentation choice, not a layout requirement:
   * the Penpot editor now sizes to its CONTAINER — the fork's workspace scss
   * uses 100%, not 100vw/100vh — so it fits the ~984px pane without overflow
   * too. But a full design tool earns the room, and the takeover gives it: the
   * whole window minus this component's header and banner. Jam boards, lighter,
   * keep the in-pane surface. Not "which engine" but "which board": the kind is
   * the honest signal, and design is the tier that wants the space. To embed
   * design in-pane instead, this one flag flips.
   */
  const fullWindow = board.kind === "design";

  // Esc leaves a full-window board, the affordance the surrounding chat chrome
  // (which the overlay covers) would otherwise provide. In-pane boards keep the
  // browser/OS meaning of Esc; only the takeover borrows it.
  useEffect(() => {
    if (!fullWindow) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [fullWindow, onClose]);

  const [capturing, setCapturing] = useState(false);
  const [captureError, setCaptureError] = useState<Error | null>(null);
  /**
   * Whether the document holds every local edit. The capture opens its OWN
   * connection, whose snapshot is the relay's acked state — capturing while
   * an edit is still in flight would record the board as it was a moment
   * ago, under a user who is looking at the stroke they just drew. Gating
   * the button on `saved` closes that window at its source — and `saved`
   * means QUIESCENCE, not one ack: the engine emits it only when no commit
   * remains in flight, because only the engine sees failures. Quiescence
   * that ends in failure arrives as `save-failed` and re-enables the button
   * too: nothing more is coming, and the capture records what IS durable.
   */
  const [dirty, setDirty] = useState(false);
  const capture = useCallback(async () => {
    if (capturing) return;
    setCapturing(true);
    setCaptureError(null);
    try {
      await pipeline.captureThumbnail(board);
      setCapturing(false);
    } catch (cause) {
      // A discarded rejection leaves the user believing the tile updated.
      setCaptureError(cause instanceof Error ? cause : new Error(String(cause)));
      setCapturing(false);
    }
  }, [board, capturing, pipeline]);

  return (
    <section
      aria-label="Board"
      // Full-window: a fixed overlay filling the viewport, so the editor's
      // container is the whole window (minus the header/banner above). It
      // covers the chat chrome (hence Esc + the Back button below are the way
      // out). In-pane otherwise, filling the board column.
      className={
        fullWindow
          ? "bk-board-fullwindow fixed inset-0 z-40 flex flex-col bg-surface"
          : "flex min-h-0 flex-1 flex-col"
      }
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2">
        <Button variant="secondary" size="sm" onClick={onClose}>
          ← Back to activities
        </Button>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{board.title}</span>
        {/* No capture on design boards: the design engine doesn't implement
            renderThumbnail yet, so the button could only ever error. Hidden here
            rather than disabled — a disabled control with no path to enablement
            is just clutter. Restore this when the engine gains the capability. */}
        {capabilities.has("edit") && board.kind !== "design" && (
          <Button
            variant="secondary"
            size="sm"
            // Disabled while in flight, so a second click cannot start a
            // capture that races the first — and while an edit is still
            // UNACKED, because the capture reads the relay's state and would
            // record the board as it was a moment ago. The label says which.
            disabled={capturing || dirty}
            title={dirty ? "Waiting for the last edit to save" : "Capture thumbnail"}
            onClick={() => {
              void capture();
            }}
          >
            {capturing ? "Capturing…" : dirty ? "Saving…" : "Capture thumbnail"}
          </Button>
        )}
      </div>
      {captureError && (
        <div
          role="alert"
          className="mx-4 mt-2 flex items-start gap-2 rounded-md border border-danger-border bg-danger-bg px-3 py-1.5 text-sm text-danger"
        >
          <span className="min-w-0 flex-1">
            Couldn’t capture a thumbnail. {captureError.message}
          </span>
          {/* Dismissable: the capture can fail for a transient reason, and the
              alert otherwise persisted until the board was closed and reopened. */}
          <button
            type="button"
            onClick={() => {
              setCaptureError(null);
            }}
            aria-label="Dismiss"
            className="shrink-0 rounded px-1 leading-none text-danger hover:opacity-70"
          >
            ✕
          </button>
        </div>
      )}
      <div
        // Full-window: a flex COLUMN, not a block. BoardHost (`bk-board-host`)
        // is otherwise a plain block child and grows to the editor's content
        // height, overflowing this definite-height box (which clips, with no
        // scroll) and pushing the editor's bottom off-screen. As a flex column
        // it constrains BoardHost to this box's height, and the `bk-surface-*`
        // flex:1 layers below propagate that down so the editor fills — not
        // exceeds — the space under the header/banner. In-pane keeps the plain
        // scrollable block (jam boards own their own height).
        className={
          fullWindow
            ? "flex min-h-0 flex-1 flex-col overflow-hidden"
            : "min-h-0 flex-1 overflow-y-auto"
        }
      >
        <BoardHost
          board={board}
          engine={engine}
          capabilities={capabilities}
          comments={comments}
          // Comments are ordinary messages in this room, so they carry
          // whatever protection it has. The board document does not.
          //
          // `undefined` while the room is unknown — loading, or a failed read.
          // `?.` would answer `false` there, which is the banner asserting the
          // discussion is exposed on no evidence at all; the neutral copy
          // exists for exactly this moment.
          {...(room.data === undefined
            ? {}
            : { discussionEncrypted: room.data.encryption.kind === "e2ee" })}
          profile={profile}
          onEvent={(event) => {
            if (event.type === "dirty") setDirty(true);
            // saved: everything landed. save-failed: nothing is in flight
            // and nothing more is coming — leaving the button on "Saving…"
            // would show a lie forever. Capture re-enables and records the
            // last durably saved state, which is what a capture IS.
            else if (event.type === "saved" || event.type === "save-failed") setDirty(false);
          }}
        />
      </div>
    </section>
  );
}
