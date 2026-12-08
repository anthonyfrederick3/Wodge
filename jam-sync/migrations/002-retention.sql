-- `deleted_at` is the SERVICE's observation that a board is gone — stamped by
-- the lifecycle sweep when the homeserver answers, from a room the service can
-- read, that the board's state event is absent or declares lifecycle "deleted".
-- No other answer stamps it: forbidden, unavailable and every transport failure
-- are no conclusion, because a room the service cannot read says nothing about
-- the boards inside it.
--
-- Deliberately a second column rather than a reuse of `purged_at`: the stamp
-- STARTS the retention window and the purge ENDS it, and the gap between the
-- two is the recovery period. Deletion is not always intended, and a board
-- restored in Matrix inside the window simply has its stamp cleared — which is
-- only possible while the stamp and the destruction are different facts.
--
-- Stamped once. The sweep re-observes a gone board on every pass, and
-- re-stamping would slide the window forward each time — a board observed gone
-- every sweep would never grow old enough to purge. The store's UPDATE guards
-- on IS NULL for exactly this.
ALTER TABLE jam_boards ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- Partial, because the retention sweep reads only stamped rows and stamped rows
-- stay a small minority of the table: a full index would be mostly NULLs, paid
-- for on every scene write. (Today's sweep enumerates all boards in one listing;
-- this index is what lets that query narrow to stamped rows when board counts
-- outgrow a single scan.)
CREATE INDEX IF NOT EXISTS jam_boards_deleted_at_idx ON jam_boards (deleted_at)
  WHERE deleted_at IS NOT NULL;
