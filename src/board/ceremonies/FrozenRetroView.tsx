import { useMemo } from "react";
import { BoardHost } from "@board-kit/boards";
import type {
  BoardEngine,
  BoardSummary,
  CapabilitySet,
  CommentStore,
  SurfaceProfile,
} from "@board-kit/contracts";
import { Button } from "../../components/primitives/Button";
import { useRoom } from "../../hooks/rooms/useRoom";
import { retroTitleOf, type RetroSessionEntry } from "./retro";

/**
 * A CLOSED retro, opened from the hub's Retros section: the frozen summary —
 * ranked topics, action items, participants, all embedded in the session
 * record at close time (room-activities design §3.2) — above the archived
 * canvas, read-only.
 *
 * Read-only is enforced twice, and both halves matter: the canvas mounts
 * with a view-only grant (no `edit`, no `comment` — this is a record, not a
 * surface), and the relay independently strips `edit` from any connection to
 * an archived board (§2.4 step 1). The client half is what the user SEES;
 * the server half is what a hand-rolled client hits.
 */
export interface FrozenRetroViewProps {
  readonly roomId: string;
  readonly entry: RetroSessionEntry;
  readonly engine: BoardEngine;
  readonly comments: CommentStore;
  readonly profile: SurfaceProfile;
  readonly onBack: () => void;
}

/** The record's whole grant. A frozen retro is looked at, never touched. */
const VIEW_ONLY: CapabilitySet = new Set(["view"]);

const count = (n: number, noun: string): string => `${String(n)} ${noun}${n === 1 ? "" : "s"}`;

export function FrozenRetroView({
  roomId,
  entry,
  engine,
  comments,
  profile,
  onBack,
}: FrozenRetroViewProps): React.JSX.Element {
  const room = useRoom(roomId);
  const summary = entry.summary;

  // A mount descriptor derived from the session, like the live surface's —
  // the catalogue refuses purpose-tagged records by design (§3.1). Archived,
  // because that is what the freeze made it.
  const archivedBoard: BoardSummary | null = useMemo(
    () =>
      entry.boardId === undefined
        ? null
        : {
            boardId: entry.boardId,
            scopeId: roomId,
            kind: "jam",
            lifecycle: "archived",
            title: retroTitleOf(entry.startedAt),
            createdBy: "",
            createdAt: entry.startedAt,
            updatedAt: entry.endedAt ?? entry.startedAt,
          },
    [entry, roomId],
  );

  return (
    <section aria-label="Retro record" className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2">
        <Button variant="secondary" size="sm" onClick={onBack}>
          ← Back to activities
        </Button>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">
          {retroTitleOf(entry.startedAt)}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="activities-summary">
          <p className="activities-meta">
            {count(entry.participants.length, "participant")}
            {summary !== undefined && ` · ${count(summary.actionItems.length, "action item")}`}
          </p>
          {summary === undefined ? (
            // Ended by a plain endSession, never through the close flow: the
            // record embeds no summary, and none is invented for it (§2.3 —
            // the record is the only authority a summary may project).
            <p className="activities-meta">No summary was recorded for this retro.</p>
          ) : (
            <>
              {summary.topics.length > 0 && (
                <section aria-label="Topics" className="activities-summary-block">
                  <h4>Topics</h4>
                  {/* Already ranked at close (votes, then node id); rendering
                      preserves the record's order rather than re-deriving it. */}
                  <ol>
                    {summary.topics.map((topic) => (
                      <li key={topic.nodeId}>
                        {topic.text}
                        <span className="activities-meta"> · {count(topic.votes, "vote")}</span>
                      </li>
                    ))}
                  </ol>
                </section>
              )}
              {summary.actionItems.length > 0 && (
                <section aria-label="Action items" className="activities-summary-block">
                  <h4>Action items</h4>
                  <ul>
                    {summary.actionItems.map((item) => (
                      <li key={item.actionId}>{item.text}</li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>
        {archivedBoard !== null && (
          <BoardHost
            board={archivedBoard}
            engine={engine}
            capabilities={VIEW_ONLY}
            comments={comments}
            {...(room.data === undefined
              ? {}
              : { discussionEncrypted: room.data.encryption.kind === "e2ee" })}
            profile={profile}
          />
        )}
      </div>
    </section>
  );
}
