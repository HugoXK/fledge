-- #1396: the review routing decision is bound to the pull request head it was
-- taken at, so a push that grows the diff cannot merge on a decision made for an
-- earlier tree. Mirrors the `decided_head_sha` column `src/db.ts` adds to the SQLite
-- table; a row written before this column reads NULL, and the merge gate refuses
-- a NULL tip as stale rather than trusting a decision it cannot place.
--
-- Idempotent: `ADD COLUMN IF NOT EXISTS` matches the additive rule in
-- `0001-jobs-and-events.sql`.

ALTER TABLE review_routing ADD COLUMN IF NOT EXISTS decided_head_sha text;
