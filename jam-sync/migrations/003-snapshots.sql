-- Durable snapshots: the scene as it was when the snapshot was taken.
--
-- A snapshot must be RESTORABLE, not merely named. An id backed by nothing
-- returns the current scene, or nothing at all, and the failure shows up only
-- when someone tries to restore — after the edits it was meant to protect
-- against.
--
-- ON DELETE CASCADE is load-bearing: without it, purging a board leaves its
-- snapshots holding the very content the purge was for, in a table the deletion
-- sweep never looks at.
CREATE TABLE IF NOT EXISTS jam_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  board_id    TEXT NOT NULL REFERENCES jam_boards(board_id) ON DELETE CASCADE,
  elements    JSONB NOT NULL,
  taken_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jam_snapshots_board_idx ON jam_snapshots (board_id);
