-- One row per board: the durable scene and the revision that makes writing it safe.
--
-- `elements` is JSONB holding the scene verbatim — opaque Excalidraw fields,
-- tombstones and fractional indices included. The relay merges scenes; it does not
-- edit them down, and a column-per-field schema would silently drop whatever a
-- newer Excalidraw adds.
--
-- `revision` is what makes a write safe to lose a race. Two updates can reconcile
-- in order and still reach the database out of order, and the loser would then
-- overwrite the winner — silently, because both writes succeed. Two handlers in one
-- instance are enough to cause it; a deploy that briefly overlaps two instances is
-- the other way. Writers compare-and-swap on it and retry on loss.
--
-- `purged_at` is why a purge is an UPDATE and not a DELETE. A deleted row leaves
-- nothing for a racing first write to lose against: the write reads absence,
-- inserts, and the board is back. A tombstone row makes every later write — insert
-- or CAS update — lose, durably. The retention sweep (Task 17) may clear tombstones
-- once their window passes; until then the row IS the deletion.
--
-- `room_id` is written server-side from scopeOf(board_id) and exists ONLY for
-- cleanup queries. It is never read to authorise: authorisation derives the room
-- from the id every time, so the two cannot disagree about which room governs a
-- board.
CREATE TABLE IF NOT EXISTS jam_boards (
  board_id    TEXT PRIMARY KEY,
  room_id     TEXT NOT NULL,
  elements    JSONB NOT NULL DEFAULT '[]'::jsonb,
  revision    BIGINT NOT NULL DEFAULT 0,
  purged_at   TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS jam_boards_room_id_idx ON jam_boards (room_id);
